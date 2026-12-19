// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Axis } from "./analysis";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, magnitude, response } from "./plant";
import type { LiveEye } from "./study";

/** The resonance ladder: single-axis sinusoids about the aim, uncompensated,
 *  read from the streak each exposure's pulses leave. */
export const LADDER = {
  coarseHz: Array.from({ length: 15 }, (_, i) => 200 + 10 * i),
  /** Fine tones span this either side of the coarse peak, at `fineStepHz`. */
  fineSpanHz: 15,
  fineStepHz: 2,
  framesPerTone: 5,
  /** LED pulses one exposure holds at most, and at least once levelled. */
  pulses: 20,
  minPulses: 6,
  /** Ring-up before the first exposure of a tone: five decay times of a Q 50 mirror near 300 Hz. */
  settleUs: 250_000,
} as const;

/** The planner's acceleration cap on a commanded sinusoid, V/ms²: the
 *  controller's 8 V/ms² less the margin its cubic fit keeps (the rig refused
 *  1.6 V and took 1.4 V at 328 Hz). */
export const LADDER_ACCEL_V_PER_MS2 = 6.4;
/** A tone flies this share of the planner's cap, never above `LADDER_MAX_V`. */
export const LADDER_CAP_SHARE = 0.9;
export const LADDER_MAX_V = 2;
/** Command headroom kept under the aim limit, V. */
const LIMIT_MARGIN_V = 0.02;
/** A tone at least this many image px enters the fit. */
export const LADDER_MIN_PX = 1;
/** |sin| of the phase step between consecutive LED pulses below which the
 *  pulses sample too few tone phases to read the amplitude. */
export const ALIAS_SIN = 0.3;

/** Amplitude a tone flies at, V: 0.9 of the planner's acceleration cap,
 *  capped at 2 V and by what the aim limit leaves around `centerV`. */
export function ladderAmplitudeV(hz: number, centerV: number, limitV: number) {
  const capV = LADDER_ACCEL_V_PER_MS2 * 1e6 / (2 * Math.PI * hz) ** 2;
  return Math.max(0, Math.min(LADDER_MAX_V, LADDER_CAP_SHARE * capV, limitV - Math.abs(centerV) - LIMIT_MARGIN_V));
}

/** Phase step between consecutive LED pulses, rad. */
export const pulseStep = (hz: number, clockHz: number) => 2 * Math.PI * hz / clockHz;
/** Whether the LED's pulses alias the tone: their phases collapse onto too few values. */
export const aliased = (hz: number, clockHz: number) => Math.abs(Math.sin(pulseStep(hz, clockHz))) < ALIAS_SIN;

/** The fine tones about a coarse peak, inside the coarse ladder's span. */
export function fineTones(peakHz: number) {
  const out: number[] = [];
  for (let hz = peakHz - LADDER.fineSpanHz; hz <= peakHz + LADDER.fineSpanHz + 1e-9; hz += LADDER.fineStepHz) out.push(Math.round(hz * 10) / 10);
  return out;
}

/** The profile between its bins, Catmull–Rom: a shift's second moment
 *  survives, where a linear blend keeps only the first. */
const sample = (profile: Float64Array, x: number) => {
  const i = Math.floor(x), t = x - i;
  if (i < -2 || i > profile.length) return 0;
  const p0 = profile[i - 1] ?? 0, p1 = profile[i] ?? 0, p2 = profile[i + 1] ?? 0, p3 = profile[i + 2] ?? 0;
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
};

/** The streak `pulses` LED pulses leave, each the still dot `dot` (unit sum,
 *  centred on the profile's middle bin), at c + A sin(φ + step·k) along the
 *  profile. */
export function streakModel(dot: Float64Array, n: number, pulses: number, step: number, c: number, a: number, phase: number) {
  const out = new Float64Array(n), mid = (dot.length - 1) / 2, r = (n - 1) / 2;
  for (let k = 0; k < pulses; k++) {
    const at = c + a * Math.sin(phase + step * k);
    for (let i = 0; i < n; i++) out[i] += sample(dot, i - r - at + mid);
  }
  return out;
}

/** Amplitude of one streak, px: the pulses' places fitted to its profile.
 *  The pulses' relative phases follow from the LED clock alone (step·k), so
 *  a tone the clock aliases is still read whenever its phases take three or
 *  more values; the absolute phase, centre, brightness and background are
 *  free. The still dot of the same exposure length and gain gives each
 *  pulse's shape, halo included. */
export function fitStreak(profile: Float64Array, dot: Float64Array, pulses: number, step: number, maxPx: number) {
  const n = profile.length, r = (n - 1) / 2;
  let sum = 0, moment = 0;
  for (let i = 0; i < n; i++) { const v = Math.max(0, profile[i]); sum += v; moment += v * (i - r); }
  const centre = sum > 0 ? moment / sum : 0;
  // In (c, u, v) with A sin(φ + s·k) = u sin(s·k) + v cos(s·k) the places
  // are linear in u and v, so the misfit has no phase wrap; brightness and
  // background are solved exactly at every step.
  const sinK = Float64Array.from({ length: pulses }, (_, k) => Math.sin(step * k));
  const cosK = Float64Array.from({ length: pulses }, (_, k) => Math.cos(step * k));
  const mid = (dot.length - 1) / 2;
  const modelOf = ([c, u, v]: readonly number[]) => {
    const out = new Float64Array(n);
    for (let k = 0; k < pulses; k++) {
      const at = c + u * sinK[k] + v * cosK[k];
      for (let i = 0; i < n; i++) out[i] += sample(dot, i - r - at + mid);
    }
    return out;
  };
  const misfit = (x: readonly number[]) => {
    const m = modelOf(x);
    let sm = 0, smm = 0, sp = 0, smp = 0;
    for (let i = 0; i < n; i++) { sm += m[i]; smm += m[i] * m[i]; sp += profile[i]; smp += m[i] * profile[i]; }
    const det = smm * n - sm * sm;
    const scale = det > 0 ? (smp * n - sm * sp) / det : 0, base = (sp - scale * sm) / n;
    const res = new Float64Array(n);
    let e = 0;
    for (let i = 0; i < n; i++) { res[i] = profile[i] - scale * m[i] - base; e += res[i] * res[i]; }
    return { res, e };
  };
  // Starts: a phase grid with the amplitude scanned along each ray.
  const starts: { x: number[]; e: number }[] = [];
  const PHASES = 12, AMPS = 12;
  for (let j = 0; j < PHASES; j++) for (let k = 1; k <= AMPS; k++) {
    const phase = 2 * Math.PI * j / PHASES, a = maxPx * (k / AMPS) ** 2;
    const x = [centre, a * Math.cos(phase), a * Math.sin(phase)];
    starts.push({ x, e: misfit(x).e });
  }
  starts.sort((p, q) => p.e - q.e);
  let best = { x: [centre, 0, 0], e: misfit([centre, 0, 0]).e };
  for (const start of starts.slice(0, 10)) {
    const found = levenberg(misfit, start.x);
    if (found.e < best.e) best = found;
  }
  // Shallow side minima sit near the true one: hop out of them.
  for (let round = 0; round < 3; round++) {
    const [c0, u0, v0] = best.x, a0 = Math.hypot(u0, v0), p0 = Math.atan2(v0, u0);
    let moved = false;
    for (const [da, dp, dc] of [[1.1, 0.4, 0], [0.9, -0.4, 0], [1.2, -0.25, 0.3], [0.8, 0.25, -0.3], [1, Math.PI / 2, 0], [1, -Math.PI / 2, 0]]) {
      const a = Math.max(0.2, a0 * da), found = levenberg(misfit, [c0 + dc, a * Math.cos(p0 + dp), a * Math.sin(p0 + dp)]);
      if (found.e < best.e * (1 - 1e-9)) { best = found; moved = true; }
    }
    if (!moved) break;
  }
  const [c, u, v] = best.x;
  const a = Math.min(maxPx, Math.hypot(u, v));
  let ss = 0;
  for (const v of profile) ss += v * v;
  return { amplitudePx: a, centre: c, residual: ss > 0 ? best.e / ss : 1 };
}

/** Levenberg–Marquardt minimum of a residual vector from `start`, its
 *  Jacobian by central differences. */
function levenberg(misfit: (x: readonly number[]) => { res: Float64Array; e: number }, start: number[], iterations = 60) {
  let x = start.slice(), current = misfit(x), lambda = 1e-3;
  const h = 1e-4, d = x.length;
  for (let it = 0; it < iterations; it++) {
    const jac = Array.from({ length: d }, (_, j) => {
      const up = x.slice(), down = x.slice();
      up[j] += h; down[j] -= h;
      const a = misfit(up).res, b = misfit(down).res;
      return a.map((v, i) => (v - b[i]) / (2 * h));
    });
    const jtj = Array.from({ length: d }, (_, i) => Array.from({ length: d }, (_, j) => jac[i].reduce((s, v, k) => s + v * jac[j][k], 0)));
    const jtr = Array.from({ length: d }, (_, i) => jac[i].reduce((s, v, k) => s + v * current.res[k], 0));
    let improved = false;
    for (let tries = 0; tries < 10 && !improved; tries++) {
      const a = jtj.map((row, i) => row.map((v, j) => i === j ? v * (1 + lambda) + 1e-12 : v));
      const delta = solve(a, jtr.map(v => -v));
      if (!delta) { lambda *= 10; continue; }
      const next = x.map((v, i) => v + delta[i]), trial = misfit(next);
      if (trial.e < current.e) {
        const gain = current.e - trial.e;
        x = next; current = trial; lambda = Math.max(1e-9, lambda / 3); improved = true;
        if (gain <= 1e-12 * current.e) return { x, e: current.e };
      } else lambda *= 10;
    }
    if (!improved) break;
  }
  return { x, e: current.e };
}

/** Solves a small dense system by Gaussian elimination with pivoting. */
function solve(a: number[][], b: number[]) {
  const n = b.length, m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(m[row][col]) > Math.abs(m[pivot][col])) pivot = row;
    if (Math.abs(m[pivot][col]) < 1e-300) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    for (let row = 0; row < n; row++) if (row !== col) {
      const f = m[row][col] / m[col][col];
      for (let k = col; k <= n; k++) m[row][k] -= f * m[col][k];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

export type LadderToneState = "ok" | "faint" | "refused" | "aliased" | "lost";
export type LadderTone = {
  hz: number; ampV: number;
  /** Median streak amplitude over the tone's frames, px, and its standard error. */
  amplitudePx: number | null; sdPx: number | null; frames: number;
  state: LadderToneState; fine: boolean;
};
export type Interval = { value: number; min: number; max: number };
export type LadderFit = {
  resonanceHz: Interval; q: Interval;
  /** Low-frequency gain, px/V: the Axes scale through the filter. */
  gainPxV: number;
  chi2: number; dof: number;
  /** The Q interval reaches its search edge. */
  qEdge: boolean;
  /** The f₀ interval reaches the searched span's edge. */
  f0Edge: boolean;
};
export type LadderAxis = { eye: LiveEye; axis: Axis; tones: LadderTone[]; fit: LadderFit | null; issue: string | null;
  /** Gain and pulses the streaks were exposed at. */
  gainDb: number | null; pulses: number | null };

const FILTER_HZ = BASELINE_FILTER_HZ * CORNER_PER_SETTING;
const Q_SEARCH: readonly [number, number] = [3, 150];
/** The f₀ and Q floors of a ladder interval: what repeat ladders on the rig agreed to. */
const F0_FLOOR = 0.001, Q_FLOOR = 0.03;
/** Δχ² of the interval, scaled by the fit's reduced χ²: about two sigma. */
const DELTA_CHI2 = 4;

/** Model |H| per unit gain: the filter and the resonance. */
export const ladderShape = (hz: number, f0: number, q: number) =>
  magnitude(response({ resonanceHz: f0, q, delayUs: 0, filterCornerHz: FILTER_HZ }, hz));

/** f₀, Q and gain fitted to the ladder's |H| = amplitude / command, over
 *  tones of at least LADDER_MIN_PX. Weights: each tone's frame scatter,
 *  floored at 3 % of its value. Intervals: Δχ² = 4 scaled by the reduced
 *  χ², floored at ±0.1 % of f₀ and ±3 % of Q. */
export function fitLadder(tones: readonly LadderTone[]): LadderFit {
  const used = tones.filter(t => t.state === "ok" && t.amplitudePx !== null && t.amplitudePx >= LADDER_MIN_PX && t.ampV > 0);
  if (used.length < 5) throw new Error(`Need at least five tones of ${LADDER_MIN_PX} px or more`);
  const f = used.map(t => t.hz), h = used.map(t => t.amplitudePx! / t.ampV);
  const sd = used.map((t, i) => Math.max((t.sdPx ?? 0) / t.ampV, 0.03 * h[i], 1e-6));
  const w = sd.map(s => 1 / (s * s));
  const peak = f[h.indexOf(Math.max(...h))];
  const span: [number, number] = [Math.max(50, Math.min(...f) - 20, peak - 40), Math.max(...f) + 20];
  const evaluate = (f0: number, q: number) => {
    let num = 0, den = 0;
    const m = f.map(x => ladderShape(x, f0, q));
    for (let i = 0; i < f.length; i++) { num += w[i] * h[i] * m[i]; den += w[i] * m[i] * m[i]; }
    const g = num / den;
    let chi = 0;
    for (let i = 0; i < f.length; i++) chi += w[i] * (h[i] - g * m[i]) ** 2;
    return { f0, q, g, chi };
  };
  const cells: ReturnType<typeof evaluate>[] = [];
  const qGrid = (lo: number, hi: number, n: number) => Array.from({ length: n }, (_, i) => lo * (hi / lo) ** (i / (n - 1)));
  for (let f0 = span[0]; f0 <= span[1]; f0 += 0.5) for (const q of qGrid(...Q_SEARCH, 60)) cells.push(evaluate(f0, q));
  let best = cells.reduce((a, b) => b.chi < a.chi ? b : a);
  // Zoom on the best cell.
  const fine: typeof cells = [];
  for (let f0 = best.f0 - 2; f0 <= best.f0 + 2; f0 += 0.02)
    for (const q of qGrid(Math.max(Q_SEARCH[0], best.q / 1.6), Math.min(Q_SEARCH[1], best.q * 1.6), 60)) fine.push(evaluate(f0, q));
  best = fine.reduce((a, b) => b.chi < a.chi ? b : a);
  const dof = used.length - 3;
  const scale = Math.max(1, best.chi / Math.max(1, dof));
  const accepted = [...cells, ...fine].filter(c => c.chi - best.chi <= DELTA_CHI2 * scale);
  const bound = (key: "f0" | "q", floor: number) => {
    const values = accepted.map(c => c[key]);
    return { value: best[key], min: Math.min(best[key] * (1 - floor), ...values), max: Math.max(best[key] * (1 + floor), ...values) };
  };
  const resonanceHz = bound("f0", F0_FLOOR), q = bound("q", Q_FLOOR);
  return { resonanceHz, q, gainPxV: best.g, chi2: best.chi, dof,
    qEdge: q.min <= Q_SEARCH[0] * 1.02 || q.max >= Q_SEARCH[1] / 1.02,
    f0Edge: resonanceHz.min <= span[0] + 0.5 || resonanceHz.max >= span[1] - 0.5 };
}

/** The coarse peak: the tone of largest |H| among those that entered the fit. */
export function coarsePeak(tones: readonly LadderTone[]) {
  const used = tones.filter(t => t.state === "ok" && t.amplitudePx !== null && t.ampV > 0);
  if (!used.length) return null;
  return used.reduce((a, b) => b.amplitudePx! / b.ampV > a.amplitudePx! / a.ampV ? b : a).hz;
}
