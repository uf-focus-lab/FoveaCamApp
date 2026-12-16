// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Axis, Spot } from "./analysis";
import { fitPulseClock, interiorPulse } from "./clock";
import { sineFundamentalScale, type FrequencyBlock } from "./frequency-plan";
import { measurementEyes, type LiveEye, type LiveSettings } from "./live-plan";

export type ResponseObservation = {
  block: number; eye: LiveEye; visit: number; startUs: number;
  riseUs: number; fallUs: number; spot?: Spot;
};
type Point = { ms: number; x: number; y: number };
export type Trace = {
  block: number; eye: LiveEye; heldOut: boolean;
  measured: Point[]; predicted: Point[]; rmsPx?: number;
};
type Component = { sin: number; cos: number };
type Transfer = {
  frequencyHz: number; gainPxV: number; delayUs: number; excessUs: number;
  x: Component; y: Component; fitRmsPx: number;
};
export type ResponseChannel = {
  eye: LiveEye; axis: Axis; interceptUs: number; slopeUsPerHz2: number;
  rmsUs: number; points: Transfer[];
};

export type ResponseResult = {
  channels: ResponseChannel[]; traces: Trace[]; issues: string[];
  clocks: Array<{ block: number; clock: ReturnType<typeof fitPulseClock> }>;
};

const tau = 2 * Math.PI;
const mean = (values: number[]) => values.reduce((sum, x) => sum + x, 0) / values.length;
const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);

export function measuredTrace(block: number, plan: FrequencyBlock, eye: LiveEye,
  rows: ResponseObservation[], dutyPct: number, clock?: ReturnType<typeof fitPulseClock>): Trace {
  const measured = rows.flatMap(({ eye: side, spot, riseUs, fallUs, startUs }) => {
    if (side !== eye || !spot || spot.rejection) return [];
    const time = clock ? interiorPulse(clock, dutyPct, riseUs, fallUs)?.pulseUs : (riseUs + fallUs) / 2;
    if (time === undefined) return [];
    return [{ ms: ((time - startUs) % (1e6 / plan.frequencyHz)) / 1000, x: spot.x, y: spot.y }];
  });
  return { block, eye, measured, predicted: [], heldOut: plan.waveform !== "sine" || plan.angleDeg % 90 !== 0 };
}

function project(trace: Trace, plan: FrequencyBlock, motion: (ms: number, axis: Axis) => number) {
  const { measured } = trace;
  if (measured.length < 12) throw new Error("Too few full pulses");
  const origin = (axis: Axis) => mean(measured.map(p => p[axis] - motion(p.ms, axis)));
  const x = origin("x"), y = origin("y");
  const predict = (ms: number) => ({ ms, x: x + motion(ms, "x"), y: y + motion(ms, "y") });
  trace.predicted = Array.from({ length: 101 }, (_, i) => predict(i * 10 / plan.frequencyHz));
  trace.rmsPx = Math.sqrt(mean(measured.map(p => {
    const q = predict(p.ms);
    return (p.x - q.x) ** 2 + (p.y - q.y) ** 2;
  })));
  return trace.rmsPx;
}

function fitTone(trace: Trace, plan: FrequencyBlock) {
  const { measured } = trace;
  const amplitude = plan.amplitudeV * sineFundamentalScale(plan);
  const phase = (ms: number) => tau * plan.frequencyHz * ms / 1000;
  const basis = (fn: (phase: number) => number) => {
    const values = measured.map(p => amplitude * fn(phase(p.ms)));
    const offset = mean(values);
    return values.map(v => v - offset);
  };
  const s = basis(Math.sin), c = basis(Math.cos);
  const ss = dot(s, s), cc = dot(c, c), sc = dot(s, c);
  const det = ss * cc - sc * sc;
  if (measured.length < 12 || det < 0.04 * (amplitude ** 2 * measured.length) ** 2)
    throw new Error("Insufficient optical phase coverage");
  const solve = (axis: Axis) => {
    const v = measured.map(p => p[axis]);
    return { sin: (dot(v, s) * cc - dot(v, c) * sc) / det,
      cos: (dot(v, c) * ss - dot(v, s) * sc) / det };
  };
  const x = solve("x"), y = solve("y");
  const fitRmsPx = project(trace, plan, (ms, axis) => {
    const h = axis === "x" ? x : y;
    return amplitude * (h.sin * Math.sin(phase(ms)) + h.cos * Math.cos(phase(ms)));
  });
  const gainPxV = Math.hypot(x.sin, x.cos, y.sin, y.cos);
  if (gainPxV * amplitude < Math.max(1, 4 * fitRmsPx)) throw new Error("Weak or inconsistent motion");
  return { frequencyHz: plan.frequencyHz, gainPxV, x, y, fitRmsPx };
}

function regress(eye: LiveEye, axis: Axis, tones: ReturnType<typeof fitTone>[]): ResponseChannel {
  if (tones.length < 3) throw new Error("Need at least three valid frequencies");
  tones.sort((a, b) => a.frequencyHz - b.frequencyHz);
  const ref = tones[0];
  // Project onto the low-frequency image direction, including optical inversion.
  const points = tones.map(t => {
    const phase = Math.atan2(-(t.x.cos * ref.x.sin + t.y.cos * ref.y.sin),
      t.x.sin * ref.x.sin + t.y.sin * ref.y.sin);
    return { ...t, delayUs: 1e6 * phase / (tau * t.frequencyHz) };
  });
  const f2 = mean(points.map(p => p.frequencyHz ** 2));
  const delay = mean(points.map(p => p.delayUs));
  const x = points.map(p => p.frequencyHz ** 2 - f2);
  const slopeUsPerHz2 = dot(x, points.map(p => p.delayUs - delay)) / dot(x, x);
  const interceptUs = delay - slopeUsPerHz2 * f2;
  const rmsUs = Math.sqrt(mean(points.map(p => (p.delayUs - interceptUs - slopeUsPerHz2 * p.frequencyHz ** 2) ** 2)));
  return { eye, axis, interceptUs, slopeUsPerHz2, rmsUs,
    points: points.map(p => ({ ...p, excessUs: p.delayUs - interceptUs })) };
}

function predict(trace: Trace, plan: FrequencyBlock, channels: ResponseChannel[]) {
  const angle = plan.angleDeg * Math.PI / 180;
  const terms = (plan.waveform === "triangle" ? [1, 3] : [1]).map(n => {
    const frequency = plan.frequencyHz * n;
    const column = (axis: Axis) => channels.find(c => c.eye === trace.eye && c.axis === axis)
      ?.points.find(p => p.frequencyHz === frequency);
    const x = column("x"), y = column("y");
    if (!x || !y) throw new Error("Missing X/Y reference at " + frequency + " Hz");
    const scale = plan.waveform === "sine" ? sineFundamentalScale(plan) :
      8 * (n === 1 ? 1 : -1) / (Math.PI * n) ** 2;
    return { x, y, frequency, amplitude: scale * plan.amplitudeV };
  });
  project(trace, plan, (ms, axis) => terms.reduce((sum, { x, y, frequency, amplitude }) => {
    const phase = tau * frequency * ms / 1000;
    const output = (h: Component) => h.sin * Math.sin(phase) + h.cos * Math.cos(phase);
    return sum + amplitude * (Math.cos(angle) * output(x[axis]) + Math.sin(angle) * output(y[axis]));
  }, 0));
}

export function estimateResponse(blocks: FrequencyBlock[], rows: ResponseObservation[], settings: LiveSettings): ResponseResult {
  const result: ResponseResult = { channels: [], traces: [], issues: [], clocks: [] };
  const { channels, traces, issues, clocks } = result;
  const attempt = (label: string, run: () => void) => {
    try { run(); } catch (e) { issues.push(label + " · " + (e instanceof Error ? e.message : String(e))); }
  };
  const eyes = measurementEyes(settings.eye);
  const label = (p: FrequencyBlock) => p.waveform + " " + p.angleDeg + "° " + p.frequencyHz + " Hz";
  blocks.forEach((plan, block) => {
    const data = rows.filter(r => r.block === block);
    attempt(label(plan), () => {
      const clock = fitPulseClock(data.map(r => ({ ...r, lit: !!r.spot })), settings.hz, settings.dutyPct);
      clocks.push({ block, clock });
      for (const eye of eyes) traces.push(measuredTrace(block, plan, eye, data, settings.dutyPct, clock));
    });
  });
  for (const eye of eyes) for (const axis of ["x", "y"] as const) {
    const tones: ReturnType<typeof fitTone>[] = [];
    for (const trace of traces) {
      const plan = blocks[trace.block];
      if (trace.eye !== eye || trace.heldOut || plan.angleDeg !== (axis === "x" ? 0 : 90)) continue;
      attempt(eye + " " + label(plan), () => tones.push(fitTone(trace, plan)));
    }
    attempt(eye + " " + axis, () => channels.push(regress(eye, axis, tones)));
  }
  for (const trace of traces.filter(t => t.heldOut)) {
    const plan = blocks[trace.block];
    attempt(trace.eye + " " + label(plan), () => predict(trace, plan, channels));
  }
  return result;
}
