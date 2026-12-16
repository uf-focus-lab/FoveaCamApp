// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { angularPose, type AnglePair, type Calibration } from "./angular";
import type { RollingField } from "./field";
import { moving, stationary, type AngularState } from "./trajectory";
import { planLocalScan } from "./modes";
import type { VoltagePair } from "@modules/mirror-link/periodic";
import type { Pos } from "@lib/controller-codec";
import type { scheduleVisit } from "./schedule";

const sides = ["left", "right"] as const;
const axes = ["x", "y"] as const;

export type MotionRequest = Pick<ReturnType<typeof scheduleVisit>,
  "profile" | "eyes" | "startUs" | "waveformUs" | "endUs" | "entryUs" | "exitUs"
> & {
  field?: RollingField;
  markers?: readonly { tOffsetUs: number; pulseUs: number }[];
  previous: VoltagePair;
  previousAngles?: AnglePair;
  ringOffsetUs?: number;
  triggerDelayUs?: number;
  previousVelocity?: AnglePair;
  aimAt: (t: number) => Pos | undefined;
  distanceMm: number | null;
  baselineMm: number;
  shiftRad: number;
  A2V: Calibration;
  voltageLimit: number;
  maxSlewVoltsPerMs: number;
  transferRampUs?: number;
  handoffAdvanceUs?: number;
  toleranceVolts: number;
  maxSamples: number;
};

export class EntrySlewError extends Error {
  constructor(readonly entryUs: number) {
    super("Approach exceeds the rolling slew limit");
  }
}

export function compileVisitMotion(o: MotionRequest) {
  const { startUs, waveformUs, endUs, entryUs, exitUs, previous, profile } = o;
  const duration = endUs - startUs;
  const first = entryUs, last = duration - exitUs, origin = waveformUs - startUs;
  if (![startUs, waveformUs, endUs, entryUs, exitUs].every(Number.isSafeInteger) ||
      entryUs <= 0 || exitUs <= 0 || first >= last || origin < first || (profile?.scan_mode !== "ellipse" && origin >= last)) {
    throw new Error("Invalid finite motion timing");
  }
  if (!(o.voltageLimit > 0 && o.voltageLimit <= 200) ||
      !(o.maxSlewVoltsPerMs > 0 && Number.isFinite(o.maxSlewVoltsPerMs)) ||
      (o.transferRampUs !== undefined && (!Number.isSafeInteger(o.transferRampUs) || o.transferRampUs <= 0)) ||
      (o.handoffAdvanceUs !== undefined && (!Number.isSafeInteger(o.handoffAdvanceUs) || o.handoffAdvanceUs < 0)) ||
      !(o.toleranceVolts > 0 && Number.isFinite(o.toleranceVolts)) ||
      !Number.isInteger(o.maxSamples) || o.maxSamples < 2 || o.maxSamples > 2048) {
    throw new Error("Invalid voltage or sample limits");
  }
  const held = o.previousAngles ?? angularPose(previous, o.A2V);
  const initial = o.previousVelocity ? { position: held, velocity: o.previousVelocity } : stationary(held);
  const used = { left: o.eyes !== "R" || moving(initial.velocity.left), right: o.eyes !== "L" || moving(initial.velocity.right) };
  const { anglesAt, transferUs, knots, handoff } = planVisitAngles(o, initial);
  function at(t: number) {
    const angles = t === 0 ? held : anglesAt(t);
    const value = {
      angles,
      left: used.left && t ? o.A2V.L(angles.left) : previous.left,
      right: used.right && t ? o.A2V.R(angles.right) : previous.right,
    };
    for (const side of sides) {
      for (const axis of axes) {
        if (!(Math.abs(value[side][axis]) <= o.voltageLimit)) {
          throw new Error(`Visit ${side} ${axis} voltage outside controller limit`);
        }
      }
    }
    return value;
  }
  const path = sampledPath([...knots].sort((a, b) => a - b), at, o.toleranceVolts, o.maxSamples);
  let peakSlewVoltsPerMs = 0;
  for (let i = 1; i < path.samples.length; i++) {
    const a = path.samples[i - 1], b = path.samples[i];
    const dt = (b.tOffsetUs - a.tOffsetUs) / 1000;
    for (const side of sides) {
      for (const axis of axes) {
        const slew = Math.abs(b[side][axis] - a[side][axis]) / dt;
        if (b.tOffsetUs > transferUs && slew > o.maxSlewVoltsPerMs) {
          const stage = b.tOffsetUs <= first ? "Launch" : b.tOffsetUs > last ? "Stop" : "Scan";
          const hint = profile ? " Reduce amplitude or frequency." : "";
          throw new Error(`${stage} exceeds the ${o.maxSlewVoltsPerMs} V/ms rolling slew limit on ${side} ${axis.toUpperCase()}.${hint}`);
        }
        peakSlewVoltsPerMs = Math.max(peakSlewVoltsPerMs, slew);
      }
    }
  }
  if (peakSlewVoltsPerMs > o.maxSlewVoltsPerMs) {
    // The projected approach and its incoming velocity need not scale linearly with duration.
    const margin = o.field ? 1.03 : 1;
    throw new EntrySlewError(Math.ceil(margin * transferUs * peakSlewVoltsPerMs / o.maxSlewVoltsPerMs) + first - transferUs);
  }
  const { left, right } = path.samples.find(sample => sample.tOffsetUs === handoff.tOffsetUs)!;
  return { ...path, peakSlewVoltsPerMs, handoff: { ...handoff, left, right } };
}

export function planVisitAngles(o: Pick<MotionRequest, "startUs" | "waveformUs" | "endUs" | "entryUs" |
  "exitUs" | "profile" | "eyes" | "baselineMm" | "shiftRad" | "distanceMm" | "ringOffsetUs" | "markers" | "transferRampUs" |
  "handoffAdvanceUs" | "triggerDelayUs" | "aimAt" | "field">, initial: AngularState) {
  const { startUs, waveformUs, endUs, entryUs, exitUs, profile } = o;
  const duration = endUs - startUs;
  const first = entryUs, last = duration - exitUs, origin = waveformUs - startUs;
  const firstMarker = o.markers?.[0];
  const lastMarker = o.markers?.at(-1);
  const exposure = firstMarker && lastMarker
    ? { tOffsetUs: firstMarker.tOffsetUs, pulseUs: lastMarker.tOffsetUs + lastMarker.pulseUs - firstMarker.tOffsetUs }
    : { tOffsetUs: first, pulseUs: last - first };
  const handoffAdvanceUs = Math.min(o.handoffAdvanceUs ?? 0, Math.max(0, o.triggerDelayUs ?? 0),
    Math.max(0, (lastMarker?.pulseUs ?? 0) - 1_000));
  const path = planLocalScan({
    initial, model: { entryUs, exitUs, baselineMm: o.baselineMm, shiftRad: o.shiftRad,
      transferRampUs: o.transferRampUs },
    handoffAdvanceUs,
    eyes: o.eyes, distanceMm: o.distanceMm, profile, durationUs: duration,
    waveformUs: origin, ringOffsetUs: o.ringOffsetUs ?? 0,
    exposure,
    aimAt: t => {
      const center = o.aimAt(startUs + t);
      if (!center) throw new Error("Missing valid target prediction");
      return center;
    },
  }, o.field);
  const advanceUs = Math.max(0, exposure.tOffsetUs + exposure.pulseUs - path.handoff.tOffsetUs);
  for (const { tOffsetUs, pulseUs } of o.markers ?? []) {
    path.knots.add(tOffsetUs).add(tOffsetUs + pulseUs);
    if (advanceUs) path.knots.add(Math.max(0, tOffsetUs - advanceUs)).add(tOffsetUs + pulseUs - advanceUs);
  }
  return path;
}

function sampledPath(
  boundaries: number[],
  at: (tOffsetUs: number) => VoltagePair & { angles: AnglePair },
  toleranceVolts: number,
  maxSamples: number,
) {
  const sample = (tOffsetUs: number) => ({ tOffsetUs, ...at(tOffsetUs) });
  const samples = [sample(boundaries[0])];
  let estimatedMaxErrorVolts = 0;
  function segment(a: ReturnType<typeof sample>, b: ReturnType<typeof sample>) {
    const span = b.tOffsetUs - a.tOffsetUs;
    let error = 0;
    let previous = a.tOffsetUs;
    for (let q = 1; q <= 3 && span > 1; q++) {
      const t = a.tOffsetUs + Math.round(span * q / 4);
      if (t === previous || t === b.tOffsetUs) continue;
      previous = t;
      const truth = at(t);
      const f = (t - a.tOffsetUs) / span;
      for (const side of sides) {
        for (const axis of axes) {
          const v = a[side][axis] + f * (b[side][axis] - a[side][axis]);
          error = Math.max(error, Math.abs(truth[side][axis] - v));
        }
      }
      if (error > toleranceVolts) {
        const mid = sample(a.tOffsetUs + Math.round(span / 2));
        segment(a, mid);
        segment(mid, b);
        return;
      }
    }
    if (samples.length >= maxSamples) throw new Error("Visit exceeds the paired sample budget");
    estimatedMaxErrorVolts = Math.max(estimatedMaxErrorVolts, error);
    samples.push(b);
  }
  for (let i = 1; i < boundaries.length; i++) {
    segment(samples[samples.length - 1], sample(boundaries[i]));
  }
  return { samples, estimatedMaxErrorVolts };
}
