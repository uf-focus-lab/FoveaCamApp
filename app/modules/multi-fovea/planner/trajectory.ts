// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Pos } from "@lib/controller-codec";
import { scanAngles, sweepUs } from "@modules/mirror-link/scan";
import { smoothStep, type AnglePair } from "./angular";
import { visitOffset, type VisitScan } from "./scan";

export type AngularState = { position: AnglePair; velocity: AnglePair }; // radians and radians/s
export type AngularHandoff = AngularState & { tOffsetUs: number };
export type AngularTrajectory = {
  durationUs: number;
  exposure: { tOffsetUs: number; pulseUs: number };
  anglesAt: (t: number) => AnglePair;
  transferUs: number;
  knots: Set<number>;
};

export type LocalScan = Pick<AngularTrajectory, "durationUs" | "exposure"> & {
  initial: AngularState;
  model: { baselineMm: number; shiftRad: number; entryUs: number; exitUs: number; transferRampUs?: number };
  eyes: "L" | "R" | "stereo";
  aimAt: (t: number) => Pos;
  distanceMm: number | null;
  profile: VisitScan | null;
  waveformUs: number;
  ringOffsetUs: number;
  handoffAdvanceUs?: number;
};

export function stationary(position: AnglePair): AngularState {
  return { position, velocity: { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } } };
}

export function scanAt(o: LocalScan, t: number, aimTime = t, radial = 1): AnglePair {
  const center = o.aimAt(aimTime);
  const delta = o.profile ? visitOffset(o.profile, (t - o.waveformUs + o.ringOffsetUs) / sweepUs(o.profile.scan_hz))
    : { x: 0, y: 0 };
  const offset = { x: delta.x * radial, y: delta.y * radial };
  if (!(Math.abs(center.x + offset.x) < Math.PI / 2 && Math.abs(center.y + offset.y) < Math.PI / 2))
    throw new Error("Target outside forward field of view");
  const pair = scanAngles(center, offset, o.model.baselineMm, o.distanceMm ?? Infinity, o.model.shiftRad);
  return { left: o.eyes === "R" ? o.initial.position.left : pair.l,
    right: o.eyes === "L" ? o.initial.position.right : pair.r };
}

export function moving(v: Pos) {
  return v.x !== 0 || v.y !== 0;
}

// Integral of quintic smoothstep. At u=1 it contributes half the span.
export function integratedStep(u: number) {
  return u ** 4 * (2.5 - 3 * u + u * u);
}

export function transferProgress(durationUs: number, rampUs?: number, knots?: Set<number>) {
  // Calibrated transfers use a bounded ramp into constant velocity even on
  // short moves. Keep the slower profile on rigs without measured dynamics.
  const cruise = rampUs === undefined ? smoothStep(Math.max(0, Math.min(1, (durationUs - 30_000) / 30_000))) : 1;
  if (!cruise) return smoothStep;
  const ramp = rampUs === undefined ? Math.min(0.3, 12_000 / durationUs) : Math.min(0.4, rampUs / durationUs);
  if (rampUs !== undefined && knots) {
    const boundary = Math.round(ramp * durationUs);
    knots.add(boundary).add(durationUs - boundary);
  }
  const distance = (u: number) => (u < ramp ? ramp * integratedStep(u / ramp) : u - ramp / 2) / (1 - ramp);
  return (u: number) => {
    const smooth = smoothStep(u);
    const traveling = u <= 0.5 ? distance(u) : 1 - distance(1 - u);
    return smooth + cruise * (traveling - smooth);
  };
}

export function withInitialVelocity(o: LocalScan, path: AngularTrajectory, launch: Partial<AnglePair> = {}): AngularTrajectory {
  const { velocity: v } = o.initial;
  if (!moving(v.left) && !moving(v.right)) return path;
  const leftIdle = o.eyes === "R", rightIdle = o.eyes === "L";
  const brakeUs = Math.min(path.transferUs, o.model.transferRampUs ?? o.model.exitUs);
  path.knots.add(brakeUs);
  function residual(side: keyof AnglePair) {
    const base = launch[side];
    return base ? { x: v[side].x - base.x, y: v[side].y - base.y } : v[side];
  }
  const left = residual("left"), right = residual("right");
  const anglesAt = (t: number) => {
    const p = path.anglesAt(t);
    const u = t / brakeUs;
    // Unit launch slope, vanishing position, velocity and acceleration at the join.
    const weight = t < brakeUs ? t * (1 - u) ** 3 * (1 + 3 * u) / 1e6 : 0;
    // The non-firing eye keeps its incoming velocity and holds its braking endpoint.
    const w = Math.min(t / brakeUs, 1);
    const brake = brakeUs * (w - integratedStep(w)) / 1e6;
    const advance = (point: Pos, speed: Pos, span: number) => ({ x: point.x + span * speed.x, y: point.y + span * speed.y });
    return { left: advance(p.left, left, leftIdle ? brake : weight),
      right: advance(p.right, right, rightIdle ? brake : weight) };
  };
  return { ...path, anglesAt };
}
