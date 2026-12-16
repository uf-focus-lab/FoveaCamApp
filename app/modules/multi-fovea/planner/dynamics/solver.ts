// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Pos } from "@lib/controller-codec";
import type { MirrorAxisModel } from "@lib/mirror-dynamics";
import type { AnglePair, Calibration } from "../angular";
import { constrainedFit, dot, type Fit } from "./fit";

type Eye = "L" | "R";
type Window = { tOffsetUs: number; pulseUs: number; cameras: readonly Eye[] };
type Sample = { tOffsetUs: number; angles: AnglePair };
type Models = Record<"x" | "y", MirrorAxisModel>;

export type PeriodicMotionInput = {
  periodUs: number;
  samples: readonly Sample[];
  windows: readonly Window[];
  models: Record<Eye, Models>;
  A2V: Calibration;
  voltageLimit: number;
  maxSlewVoltsPerMs: number;
  timingUncertaintyUs?: number;
};

export type PeriodicMotionResult = {
  samples: (Sample & { left: Pos; right: Pos; predictedAngles: AnglePair })[];
  peakSlewVoltsPerMs: number;
  peakVolts: number;
  metrics: Record<Eye, { peakRad: number; rmsRad: number; shiftedPeakRad: number }>;
};

const tau = 2 * Math.PI;
const exposureGuardUs = 200;
const gapWeight = .0005;
const accelerationPenalty = 1e-6;

function basis(period: number, harmonics: number, t: number) {
  const row = new Float64Array(2 * harmonics + 1);
  row[0] = 1;
  for (let i = 1; i <= harmonics; i++) {
    const phase = i * tau * t / period;
    row[i] = Math.cos(phase);
    row[i + harmonics] = Math.sin(phase);
  }
  return row;
}

// Fifth-order Bessel with a 72 Hz chip corner at the 120 Hz driver setting,
// followed by the mechanical pole pair and the calibrated residual delay.
export function response(hz: number, resonance: number, q: number, delayUs: number) {
  const s = 2.42741070215263 * hz / 72;
  const a = 945 - 420 * s ** 2 + 15 * s ** 4;
  const b = 945 * s - 105 * s ** 3 + s ** 5;
  const r = hz / resonance, c = 1 - r * r, d = r / q;
  const re = a * c - b * d, im = b * c + a * d;
  const phase = tau * hz * delayUs * 1e-6, u = Math.cos(phase), v = Math.sin(phase);
  const scale = 945 / (re * re + im * im);
  return { re: scale * (re * u - im * v), im: -scale * (im * u + re * v) };
}

function responseMap(freq: number[], model: MirrorAxisModel, resonance: number, q: number) {
  const gains = freq.map(f => response(f, resonance, q, model.delayUs));
  return (input: Float64Array, output: Float64Array, transpose = false) => {
    output[0] = input[0];
    for (let i = 0; i < gains.length; i++) {
      const j = i + 1, k = j + gains.length;
      const re = gains[i].re, im = transpose ? -gains[i].im : gains[i].im;
      output[j] = input[j] * re - input[k] * im;
      output[k] = input[k] * re + input[j] * im;
    }
  };
}

function fit(axis: MirrorAxisModel, freq: number[], grid: Float64Array[], target: number[], weight: number[]): Fit {
  const n = grid[0].length;
  const normal = Array.from({ length: n }, () => new Float64Array(n));
  const rhs = new Float64Array(n), row = new Float64Array(n);
  const scenarios = [...new Set([...axis.resonanceBoundsHz, axis.resonanceHz])];
  for (const r of scenarios) {
    const transform = responseMap(freq, axis, r, axis.q);
    for (let t = 0; t < grid.length; t++) {
      transform(grid[t], row);
      for (let i = 0; i < n; i++) {
        const w = row[i] * weight[t];
        rhs[i] += target[t] * w;
        for (let j = 0; j <= i; j++) normal[i][j] += w * row[j];
      }
    }
  }
  for (let i = 1; i < n; i++) {
    const hz = freq[(i - 1) % freq.length];
    normal[i][i] += accelerationPenalty * grid.length * scenarios.length * (hz / 100) ** 4 / 2;
  }
  return { normal, rhs };
}

function derivative(convert: (p: Pos) => Pos, p: Pos, axis: keyof Pos) {
  const delta = 1e-6;
  const a = convert({ ...p, [axis]: p[axis] - delta }), b = convert({ ...p, [axis]: p[axis] + delta });
  return { x: (b.x - a.x) / (2 * delta), y: (b.y - a.y) / (2 * delta) };
}

function belongs(t: number, w: Window, period: number, guard = 0) {
  return ((t - w.tOffsetUs + guard) % period + period) % period < w.pulseUs + 2 * guard;
}

export function reference(input: PeriodicMotionInput, side: keyof AnglePair, times: number[]) {
  const { samples, periodUs } = input;
  let index = 0;
  return times.map(t => {
    while (index + 1 < samples.length && samples[index + 1].tOffsetUs <= t) index++;
    const a = samples[index], b = samples[index + 1] ?? samples[0];
    const w = (t - a.tOffsetUs) / ((samples[index + 1]?.tOffsetUs ?? periodUs) - a.tOffsetUs);
    const p = a.angles[side], q = b.angles[side];
    return { x: p.x + w * (q.x - p.x), y: p.y + w * (q.y - p.y) };
  });
}

function solveEye(input: PeriodicMotionInput, eye: Eye, freq: number[], times: number[], grid: Float64Array[], slopes: Float64Array[]) {
  const axis = input.models[eye], convert = input.A2V[eye];
  const windows = input.windows.filter(w => w.cameras.includes(eye));
  const path = reference(input, eye === "L" ? "left" : "right", times);
  if (!windows.length) {
    const angles = times.map(() => path[0]);
    return { angles, predicted: angles, metrics: { peakRad: 0, shiftedPeakRad: 0, rmsRad: 0 } };
  }
  const weight = times.map(t => windows.some(w => belongs(t, w, input.periodUs, exposureGuardUs)) ? 1 : gapWeight);
  const model = (k: keyof Pos) => fit(axis[k], freq, grid, path.map(p => p[k]), weight);
  const mean = { x: 0, y: 0 };
  for (const p of path) { mean.x += p.x / times.length; mean.y += p.y / times.length; }
  const coeff = constrainedFit(model("x"), model("y"), slopes, derivative(convert, mean, "x"),
    derivative(convert, mean, "y"), input.maxSlewVoltsPerMs * .975);
  const angles = grid.map(row => ({ x: dot(row, coeff.x), y: dot(row, coeff.y) }));
  function predict(k: keyof Pos) {
    const m = axis[k], transformed = new Float64Array(coeff[k].length);
    responseMap(freq, m, m.resonanceHz, m.q)(coeff[k], transformed, true);
    return grid.map(row => dot(row, transformed));
  }
  const x = predict("x"), y = predict("y");
  return { angles, predicted: x.map((v, i) => ({ x: v, y: y[i] })), metrics: evaluate(input, eye, windows, freq, coeff) };
}

function evaluate(input: PeriodicMotionInput, eye: Eye, windows: Window[], freq: number[],
                  coeff: Record<keyof Pos, Float64Array>) {
  const model = input.models[eye], period = input.periodUs;
  const timing = Math.max(input.timingUncertaintyUs ?? 0, model.x.timingUncertaintyUs, model.y.timingUncertaintyUs);
  const count = Math.ceil(period / 25);
  const grid = Array.from({length: count}, (_, i) => basis(period, freq.length, i * period / count));
  const ticks = new Set<number>();
  for (const w of windows) {
    for (let t = 0; t < w.pulseUs; t += 25) ticks.add((w.tOffsetUs + t) % period);
    ticks.add((w.tOffsetUs + w.pulseUs - 1) % period);
  }
  const times = Array.from(ticks).sort((a,b) => a - b);
  const target = reference(input, eye === "L" ? "left" : "right", times);
  const offsets = timing > 0 ? 9 : 1;
  const indices = new Uint32Array(times.length * offsets), mix = new Float64Array(indices.length);
  for (let i = 0; i < times.length; i++) {
    for (let j = 0; j < offsets; j++) {
      const t = times[i] + (j - (offsets - 1) / 2) * timing / 4;
      const f = ((t % period + period) % period) * count / period;
      const k = i * offsets + j;
      indices[k] = Math.floor(f);
      mix[k] = f - indices[k];
    }
  }
  function envelope(axis: keyof Pos) {
    const m = model[axis], [lo, hi] = m.resonanceBoundsHz;
    const resonances = new Set([lo, (lo + m.resonanceHz) / 2, m.resonanceHz, (hi + m.resonanceHz) / 2, hi]);
    const maxima = new Float64Array(indices.length), expected = new Float64Array(indices.length);
    for (let i = 0; i < times.length; i++) expected.fill(target[i][axis], i * offsets, (i+1) * offsets);
    const wave = new Float64Array(count + 1);
    const transformed = new Float64Array(coeff[axis].length);
    for (const r of resonances) {
      for (const q of new Set([...m.qBounds, m.q])) {
        responseMap(freq, m, r, q)(coeff[axis], transformed, true);
        for (let i = 0; i < count; i++) wave[i] = dot(grid[i], transformed);
        wave[count] = wave[0];
        for (let i = 0; i < indices.length; i++) {
          const k = indices[i], p = wave[k], v = p + (wave[k+1] - p) * mix[i];
          maxima[i] = Math.max(maxima[i], Math.abs(v - expected[i]) + m.residualRad);
        }
      }
    }
    return maxima;
  }
  const x = envelope("x"), y = envelope("y");
  let peak = 0, shifted = 0, sum = 0;
  for (let i = 0; i < x.length; i++) {
    const squared = x[i] ** 2 + y[i] ** 2;
    shifted = Math.max(shifted, squared);
    if (i % offsets !== (offsets-1)/2) continue;
    peak = Math.max(peak, squared);
    sum += squared;
  }
  if (!Number.isFinite(shifted)) throw new Error("Invalid periodic prediction");
  return { peakRad: Math.sqrt(peak), shiftedPeakRad: Math.sqrt(shifted), rmsRad: Math.sqrt(sum / times.length) };
}

/** Steady-state candidate only. Times refer to desired optical motion, including the shutter offset. */
export function solvePeriodicMotion(input: PeriodicMotionInput): PeriodicMotionResult {
  const { periodUs, samples, windows, models } = input;
  if (!Number.isSafeInteger(periodUs) || periodUs < 5_000 || periodUs > 2047 * 50 ||
      !samples.length || samples[0].tOffsetUs !== 0 || samples.some((s,i) => !Number.isSafeInteger(s.tOffsetUs)
        || s.tOffsetUs > periodUs || (i > 0 && s.tOffsetUs <= samples[i-1].tOffsetUs)) ||
      !windows.length || windows.some(w => !Number.isSafeInteger(w.tOffsetUs) || w.tOffsetUs < 0 ||
        !Number.isSafeInteger(w.pulseUs) || w.pulseUs <= 0 || w.pulseUs > periodUs || !w.cameras.length)) {
    throw new Error("Invalid periodic motion timeline");
  }
  const lower = Math.min(...[models.L.x,models.L.y,models.R.x,models.R.y].map(m => m.resonanceBoundsHz[0]));
  const n = Math.min(24, Math.floor(Math.min(240, .8 * lower) * periodUs / 1e6));
  if (!(n > 0 && Number.isFinite(input.maxSlewVoltsPerMs) && input.maxSlewVoltsPerMs > 0 &&
        input.voltageLimit > 0 && input.voltageLimit <= 200)) throw new Error("Invalid periodic motion limits");
  const freq = Array.from({ length: n }, (_, i) => (i + 1) * 1e6 / periodUs);
  const count = Math.ceil(periodUs / 50);
  const times = Array.from({ length: count }, (_, i) => Math.round(i * periodUs / count));
  const grid = times.map(t => basis(periodUs, n, t));
  const slopes = grid.map(row => {
    const d = new Float64Array(row.length);
    for (let i = 1; i <= n; i++) {
      const speed = tau * freq[i - 1] / 1000;
      d[i] = -speed * row[i + n];
      d[i + n] = speed * row[i];
    }
    return d;
  });
  const L = solveEye(input, "L", freq, times, grid, slopes);
  const R = solveEye(input, "R", freq, times, grid, slopes);
  const path = [...times, periodUs].map((tOffsetUs, i) => {
    const angles = { left: L.angles[i % count], right: R.angles[i % count] };
    const predictedAngles = { left: L.predicted[i % count], right: R.predicted[i % count] };
    return { tOffsetUs, angles, predictedAngles, left: input.A2V.L(angles.left), right: input.A2V.R(angles.right) };
  });
  let peakVolts = 0, peakSlewVoltsPerMs = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], dt = (b.tOffsetUs - a.tOffsetUs) / 1000;
    for (const side of ["left","right"] as const) for (const axis of ["x","y"] as const) {
      peakVolts = Math.max(peakVolts, Math.abs(b[side][axis]));
      peakSlewVoltsPerMs = Math.max(peakSlewVoltsPerMs, Math.abs(b[side][axis]-a[side][axis]) / dt);
    }
  }
  if (!(peakVolts <= input.voltageLimit && peakSlewVoltsPerMs <= input.maxSlewVoltsPerMs)) {
    throw new Error("Periodic command exceeds the calibrated voltage or slew limit");
  }
  return { samples: path, peakVolts, peakSlewVoltsPerMs, metrics: { L: L.metrics, R: R.metrics } };
}
