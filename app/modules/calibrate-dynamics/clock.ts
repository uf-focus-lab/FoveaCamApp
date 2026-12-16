// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { detectSpots } from "./analysis";
import type { DynamicsSource } from "./types";

type Observation = { riseUs: number; fallUs: number; lit: boolean };
export type PulseSettings = { hz: number; dutyPct: number; thresholdPct: number };

export function fitPulseClock(observations: Observation[], hz: number, dutyPct: number) {
  const periodUs = 1e6 / hz;
  const duty = dutyPct / 100;
  const fraction = observations.filter(o => o.lit).length / observations.length;
  if (observations.length < 64 || !(fraction > 0.05 && fraction < 0.95) ||
      observations.some(o => !(o.fallUs > o.riseUs && o.fallUs - o.riseUs < periodUs * (1 - duty))))
    throw new Error("Need short exposures with a mix of lit and dark frames");
  const start = observations.reduce((min, o) => Math.min(min, o.riseUs), Infinity);
  const rows = observations.map(o => ({
    cycles: ((o.riseUs + o.fallUs) / 2 - start) / periodUs,
    width: (o.fallUs - o.riseUs) / periodUs, lit: o.lit,
  }));
  const span = rows.reduce((max, r) => Math.max(max, r.cycles), 0);
  const step = 1 / (12 * span);
  if (span < 500 || span * observations.length > 5e8) throw new Error("Select a short continuous PWM recording");

  // The first harmonic of the hit/miss sequence locates the free-running optical clock.
  const candidates = [];
  for (let ratio = 0.998; ratio <= 1.002; ratio += step) {
    let re = 0, im = 0;
    for (const r of rows) {
      const angle = 2 * Math.PI * r.cycles * ratio;
      const weight = Number(r.lit) - fraction;
      re += weight * Math.cos(angle);
      im += weight * Math.sin(angle);
    }
    candidates.push({ ratio, phase: Math.atan2(im, re) / (2 * Math.PI), power: re * re + im * im });
  }
  candidates.sort((a, b) => b.power - a.power);
  const peak = candidates[0];
  if (candidates.some(p => Math.abs(p.ratio - peak.ratio) * span > 0.5 && p.power > 0.8 * peak.power))
    throw new Error("Ambiguous PWM clock");

  function score(ratio: number, phase: number) {
    let errors = 0, loss = 0;
    for (const r of rows) {
      const cycles = r.cycles * ratio - phase;
      const edge = Math.abs(cycles - Math.round(cycles)) - (ratio * r.width + duty) / 2;
      if ((edge <= 0) !== r.lit) {
        errors++;
        loss += Math.abs(edge);
      }
    }
    return { ratio, phase, errors, loss };
  }
  let best = score(peak.ratio, peak.phase);
  for (const divisor of [6, 40, 180]) {
    const { ratio, phase } = best;
    for (let i = -8; i <= 8; i++) {
      for (let j = -8; j <= 8; j++) {
        const fit = score(ratio + i * step / divisor, phase + j * step * span / divisor);
        if (fit.errors < best.errors || (fit.errors === best.errors && fit.loss < best.loss)) best = fit;
      }
    }
  }
  if (best.errors > observations.length * 0.03 || Math.abs(best.ratio - 1) >= 0.002)
    throw new Error("Pulse clock disagrees with observed illumination");
  return { originUs: start + best.phase * periodUs / best.ratio, periodUs: periodUs / best.ratio,
    hz: hz * best.ratio, mismatches: best.errors, observations: observations.length };
}

export function interiorPulse(clock: ReturnType<typeof fitPulseClock>, dutyPct: number, riseUs: number, fallUs: number) {
  const guardUs = clock.periodUs * (dutyPct / 200 + 0.04);
  const cycle = Math.round(((riseUs + fallUs) / 2 - clock.originUs) / clock.periodUs);
  const pulseUs = clock.originUs + cycle * clock.periodUs;
  if (pulseUs - riseUs > guardUs && fallUs - pulseUs > guardUs) return { cycle, pulseUs };
}

export async function recoverPulses(source: DynamicsSource, settings: PulseSettings) {
  const { hz, dutyPct, thresholdPct } = settings;
  const run = source.frames[0]?.run;
  if (run == null || source.frames.some(f => !f.timeline || f.run !== run ||
    ![f.timeline.startedUs, f.timeline.plannedStartUs, f.timeline.waveformUs, f.timeline.periodUs].every(Number.isSafeInteger) ||
    f.durationUs >= (1 - dutyPct / 100) * 1e6 / hz))
    throw new Error("Select one fully timed run with exposures shorter than a pulse period");
  const rows = [];
  for (const [index, frame] of source.frames.entries()) {
    const spots = detectSpots(await source.load(index), thresholdPct);
    if (spots.length > 1 || spots[0]?.rejection)
      throw new Error("Expected one isolated, unclipped LED at visit " + frame.visit + " " + frame.eye);
    const { riseUs, fallUs } = frame.timeline!;
    rows.push({ frame, riseUs, fallUs, lit: spots.length > 0, spot: spots[0] });
  }
  const clock = fitPulseClock(rows, hz, dutyPct);
  const samples = rows.flatMap(({ frame, riseUs, fallUs, spot }) => {
    if (!spot) return [];
    const pulse = interiorPulse(clock, dutyPct, riseUs, fallUs);
    if (!pulse) return [];
    const { eye, visit, marker, frameSeq, timeline, targetId } = frame;
    return [{ eye, visit, marker, frameSeq, targetId, timeline, ...pulse, ...spot }];
  });
  if (!samples.length) throw new Error("No unambiguous interior pulses");
  return { schema: "fovea.mirror-pulses/v1", source: source.name, run, settings, clock, samples };
}

export type PulseBatch = Awaited<ReturnType<typeof recoverPulses>>;
