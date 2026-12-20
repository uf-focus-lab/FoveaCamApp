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

/** A streak read's starting amplitude, px: the tone's earlier frames, the
 *  previous tone or the stored model. */
export type StreakSeed = { amplitudePx: number;
  /** The misfit share reads of this tone, or the last, typically leave. */
  residual?: number };
export type StreakRead = { amplitudePx: number; centre: number; residual: number;
  /** The read ran into a bound, the physics limit or zero: never a data point. */
  bound: boolean };

/** Misfit share above which a seeded read searches from scratch, or this
 *  multiple of the seed's typical share. */
export const STREAK_RESTART_RESIDUAL = 0.05;
const RESTART_OVER_TYPICAL = 2;
/** Amplitudes about the seed whose phases start the one LM run. */
const SEED_SCALES = [0.7, 1, 1.4];
/** A read below this many px sits on the zero bound. */
export const STREAK_FLOOR_PX = 0.25;
/** Phases tried at each seeded amplitude before the one LM run. */
const SEED_PHASES = 12;
/** Grid phases sit off the axes: the LED's phase set is symmetric, so
 *  u = 0 or v = 0 is a saddle LM cannot leave. */
const PHASE_OFFSET = 0.37;

/** Amplitude of one streak, px: the pulses' places fitted to its profile.
 *  The pulses' relative phases follow from the LED clock alone (step·k), so
 *  a tone the clock aliases is still read whenever its phases take three or
 *  more values; the absolute phase, centre, brightness and background are
 *  free. The still dot of the same exposure length and gain gives each
 *  pulse's shape, halo included. The profile holds the whole streak: light
 *  a placement puts outside it counts against the fit, so a few pulses at a
 *  raised brightness never stand in for the rest. With a seed one LM run
 *  starts from the best phase at that amplitude; a blind search runs only
 *  without one or when the seeded read misfits. */
export function fitStreak(profile: Float64Array, dot: Float64Array, pulses: number, step: number, maxPx: number,
                          seed: StreakSeed | null = null): StreakRead {
  const n = profile.length, r = (n - 1) / 2;
  let sum = 0, moment = 0, sp = 0, ss = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, profile[i]);
    sum += v; moment += v * (i - r); sp += profile[i]; ss += profile[i] * profile[i];
  }
  const centre = sum > 0 ? moment / sum : 0;
  // In (c, u, v) with A sin(φ + s·k) = u sin(s·k) + v cos(s·k) the places
  // are linear in u and v, so the misfit has no phase wrap; brightness and
  // background are solved exactly at every step.
  const sinK = Float64Array.from({ length: pulses }, (_, k) => Math.sin(step * k));
  const cosK = Float64Array.from({ length: pulses }, (_, k) => Math.cos(step * k));
  const mid = (dot.length - 1) / 2;
  let dotSum = 0;
  for (const v of dot) dotSum += v;
  const light = pulses * dotSum;
  const model = new Float64Array(n);
  const misfit = (x: readonly number[]) => {
    const [c, u, v] = x;
    model.fill(0);
    for (let k = 0; k < pulses; k++) {
      const at = c + u * sinK[k] + v * cosK[k];
      for (let i = 0; i < n; i++) model[i] += sample(dot, i - r - at + mid);
    }
    let sm = 0, smm = 0, smp = 0;
    for (let i = 0; i < n; i++) { sm += model[i]; smm += model[i] * model[i]; smp += model[i] * profile[i]; }
    // What the pulses' dots lack inside the profile fell outside it.
    const outside = light > 0 ? Math.max(0, 1 - sm / light) * Math.sqrt(n) : 0;
    const det = (smm + outside * outside) * n - sm * sm;
    const scale = det > 0 ? (smp * n - sm * sp) / det : 0, base = (sp - scale * sm) / n;
    const res = new Float64Array(n + 1);
    let e = 0;
    for (let i = 0; i < n; i++) { res[i] = profile[i] - scale * model[i] - base; e += res[i] * res[i]; }
    res[n] = -scale * outside;
    e += res[n] * res[n];
    return { res, e };
  };
  const at = (a: number, phase: number, c = centre) => [c, a * Math.cos(phase), a * Math.sin(phase)];
  const share = (e: number) => ss > 0 ? e / ss : 1;
  const amplitude = (x: readonly number[]) => Math.hypot(x[1], x[2]);
  const pinned = (x: readonly number[]) => amplitude(x) >= 0.98 * maxPx || amplitude(x) < STREAK_FLOOR_PX;
  let best: { x: number[]; e: number } | null = null;
  if (seed && seed.amplitudePx > 0) {
    // The neighbour's seed and the profile's own broadening over the dot's:
    // a seed that has locked onto a side minimum never decides alone.
    const broadened = Math.sqrt(Math.max(0, 2 * (varianceOf(profile, DOT_WIDTH_REACH_PX + seed.amplitudePx) - varianceOf(dot, DOT_WIDTH_REACH_PX))));
    const seeds = [seed.amplitudePx];
    if (broadened > 2 * STREAK_FLOOR_PX && Math.abs(broadened / seed.amplitudePx - 1) > 0.15) seeds.push(broadened);
    for (const amplitudeSeed of seeds) {
      let start = at(0, 0), startE = Infinity;
      for (const scale of SEED_SCALES) for (let j = 0; j < SEED_PHASES; j++) {
        const a = Math.min(0.9 * maxPx, Math.max(2 * STREAK_FLOOR_PX, scale * amplitudeSeed));
        const x = at(a, 2 * Math.PI * (j + PHASE_OFFSET) / SEED_PHASES), e = misfit(x).e;
        if (e < startE) { start = x; startE = e; }
      }
      const found = levenberg(misfit, start);
      if (!best || found.e < best.e) best = found;
    }
  }
  const misfits = (e: number) => share(e) > STREAK_RESTART_RESIDUAL ||
    (seed?.residual !== undefined && share(e) > RESTART_OVER_TYPICAL * seed.residual + 1e-4);
  if (!best || misfits(best.e) || pinned(best.x)) {
    // Blind: a phase grid with the amplitude scanned along each ray.
    const starts: { x: number[]; e: number }[] = [];
    const PHASES = 12, AMPS = 12;
    for (let j = 0; j < PHASES; j++) for (let k = 1; k <= AMPS; k++) {
      const x = at(maxPx * (k / AMPS) ** 2, 2 * Math.PI * (j + PHASE_OFFSET) / PHASES);
      starts.push({ x, e: misfit(x).e });
    }
    starts.sort((p, q) => p.e - q.e);
    best ??= { x: at(0, 0), e: misfit(at(0, 0)).e };
    for (const start of starts.slice(0, 10)) {
      const found = levenberg(misfit, start.x);
      if (found.e < best.e) best = found;
    }
    // Shallow side minima sit near the true one: hop out of them.
    for (let round = 0; round < 3; round++) {
      const [c0, u0, v0] = best.x, a0 = Math.hypot(u0, v0), p0 = Math.atan2(v0, u0);
      let moved = false;
      for (const [da, dp, dc] of [[1.1, 0.4, 0], [0.9, -0.4, 0], [1.2, -0.25, 0.3], [0.8, 0.25, -0.3], [1, Math.PI / 2, 0], [1, -Math.PI / 2, 0]]) {
        const found = levenberg(misfit, at(Math.max(0.2, a0 * da), p0 + dp, c0 + dc));
        if (found.e < best.e * (1 - 1e-9)) { best = found; moved = true; }
      }
      if (!moved) break;
    }
  }
  return { amplitudePx: amplitude(best.x), centre: best.x[0], residual: share(best.e), bound: pinned(best.x) };
}

/** Variance of a profile's light within `reach` of its centroid, its negative bins clipped. */
function varianceOf(p: ArrayLike<number>, reach: number) {
  let sum = 0, moment = 0;
  for (let i = 0; i < p.length; i++) { const v = Math.max(0, p[i]); sum += v; moment += v * i; }
  if (!(sum > 0)) return 0;
  const centre = moment / sum;
  let w = 0, m2 = 0;
  for (let i = Math.max(0, Math.ceil(centre - reach)); i <= Math.min(p.length - 1, Math.floor(centre + reach)); i++) {
    const v = Math.max(0, p[i]); w += v; m2 += v * (i - centre) ** 2;
  }
  return w > 0 ? m2 / w : 0;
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

export type LadderToneState = "ok" | "faint" | "refused" | "aliased" | "lost" | "pinned" | "unsteady";
export type LadderTone = {
  hz: number; ampV: number;
  /** Median streak amplitude over the tone's agreeing frames, px, and its standard error. */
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
  /** Why the ladder cannot stand, or null: a failed ladder never enters a record. */
  failed: string | null;
};
export type LadderAxis = { eye: LiveEye; axis: Axis; tones: LadderTone[]; fit: LadderFit | null; issue: string | null;
  /** Gain and pulses the streaks were exposed at, and the still dot's peak share of full scale. */
  gainDb: number | null; pulses: number | null; stillPeak?: number | null;
  /** f₀ of the smooth fit to the coarse tones the fine tones centre on. */
  coarseHz?: number | null;
  /** The still dot's rms width along the axis, px: it sets each read's resolution. */
  dotWidthPx?: number | null };

const FILTER_HZ = BASELINE_FILTER_HZ * CORNER_PER_SETTING;
const Q_SEARCH: readonly [number, number] = [3, 150];
/** The largest Q a mirror is taken to have when bounding a streak's length. */
export const LADDER_PLAUSIBLE_Q = 60;
/** The f₀ and Q floors of a ladder interval: what repeat ladders on the rig agreed to. */
const F0_FLOOR = 0.001, Q_FLOOR = 0.03;
/** Δχ² of the interval, scaled by the fit's reduced χ²: about two sigma. */
const DELTA_CHI2 = 4;
/** A reduced χ² above this is no resonance fit. */
export const LADDER_CHI2_LIMIT = 25;
/** Frames of one tone agree when their robust spread stays under this share of the median (plus 0.1 px). */
export const TONE_SCATTER_SHARE = 0.2;
/** Agreeing frames a tone needs. */
const TONE_MIN_FRAMES = 3;
/** A streak of amplitude A on a dot of rms width w is read through the
 *  broadening it adds, A²/2 against w²: a relative error ε in the dot's
 *  variance model is an error ε w² / A in A, small for long streaks and
 *  dominant for streaks shorter than the dot. ε is calibrated on the 24 rig
 *  ladders of runs 13 and 15 (s22, s24): their pooled χ²/dof is 1 at 0.022. */
export const DOT_VARIANCE_ACCURACY = 0.022;
/** Radius about the still dot's centre its width is measured over, px. */
export const DOT_WIDTH_REACH_PX = 25;

/** A tone's honest error, px: its frames' scatter and the read's resolution on a dot of this width. */
export const toneErrorPx = (t: Pick<LadderTone, "amplitudePx" | "sdPx">, dotWidthPx = 0) =>
  Math.hypot(t.sdPx ?? 0, t.amplitudePx ? DOT_VARIANCE_ACCURACY * dotWidthPx * dotWidthPx / t.amplitudePx : 0);

/** The rms width of a dot profile about its centroid, within `DOT_WIDTH_REACH_PX`. */
export function dotWidthPx(dot: ArrayLike<number>) {
  const variance = varianceOf(dot, DOT_WIDTH_REACH_PX);
  return variance > 0 ? Math.sqrt(variance) : null;
}

const filterMag = (hz: number) => magnitude(response({ resonanceHz: 0, q: 1, delayUs: 0, filterCornerHz: FILTER_HZ }, hz));
const resonanceMag = (hz: number, f0: number, q: number) => {
  const x = hz / f0;
  return 1 / Math.hypot(1 - x * x, x / q);
};

/** Model |H| per unit gain: the filter and the resonance. */
export const ladderShape = (hz: number, f0: number, q: number) => filterMag(hz) * resonanceMag(hz, f0, q);

/** The longest streak a tone can draw, px: its command through the Axes
 *  scale at the largest |H| a plausible mirror has at that frequency. */
export const ladderBoundPx = (hz: number, ampV: number, pxPerV: number) =>
  ampV * pxPerV * ladderShape(hz, hz, LADDER_PLAUSIBLE_Q);

/** A tone from its frames' reads: bound reads never count, the rest must
 *  agree. Zero spread is a pinned fit, not a perfect one. */
export function toneOfReads(reads: readonly StreakRead[]): Pick<LadderTone, "amplitudePx" | "sdPx" | "frames" | "state"> {
  if (!reads.length) return { amplitudePx: null, sdPx: null, frames: 0, state: "lost" };
  const valid = reads.filter(r => !r.bound).map(r => r.amplitudePx).sort((a, b) => a - b);
  const all = reads.map(r => r.amplitudePx).sort((a, b) => a - b);
  if (valid.length < TONE_MIN_FRAMES)
    return { amplitudePx: all[all.length >> 1], sdPx: null, frames: reads.length, state: "pinned" };
  const median = valid[valid.length >> 1];
  const spread = 1.4826 * [...valid.map(v => Math.abs(v - median))].sort((a, b) => a - b)[valid.length >> 1];
  const out = { amplitudePx: median, sdPx: spread / Math.sqrt(valid.length), frames: valid.length };
  if (spread === 0) return { ...out, state: "pinned" };
  if (spread > TONE_SCATTER_SHARE * median + 0.1) return { ...out, state: "unsteady" };
  return { ...out, state: median < LADDER_MIN_PX ? "faint" : "ok" };
}

const usedTones = (tones: readonly LadderTone[]) =>
  tones.filter(t => t.state === "ok" && t.amplitudePx !== null && t.amplitudePx >= LADDER_MIN_PX && t.ampV > 0);

type Shape = { f0: number; q: number; g: number; chi: number };

/** f₀, Q and gain of |H| = amplitude / command through least squares: a
 *  grid start, then LM in (f₀, ln Q) with the gain solved exactly. */
function fitShape(f: number[], h: number[], w: number[], span: [number, number]) {
  const filter = f.map(filterMag);
  const evaluate = (f0: number, q: number): Shape => {
    let num = 0, den = 0;
    const m = f.map((x, i) => filter[i] * resonanceMag(x, f0, q));
    for (let i = 0; i < f.length; i++) { num += w[i] * h[i] * m[i]; den += w[i] * m[i] * m[i]; }
    const g = den > 0 ? num / den : 0;
    let chi = 0;
    for (let i = 0; i < f.length; i++) chi += w[i] * (h[i] - g * m[i]) ** 2;
    return { f0, q, g, chi };
  };
  const clampQ = (lnq: number) => Math.exp(Math.min(Math.log(Q_SEARCH[1]), Math.max(Math.log(Q_SEARCH[0]), lnq)));
  let best = evaluate(span[0], 10);
  for (let f0 = span[0]; f0 <= span[1]; f0 += 0.5)
    for (let i = 0; i < 24; i++) {
      const c = evaluate(f0, Q_SEARCH[0] * (Q_SEARCH[1] / Q_SEARCH[0]) ** (i / 23));
      if (c.chi < best.chi) best = c;
    }
  const misfit = ([f0, lnq]: readonly number[]) => {
    const q = clampQ(lnq), c = evaluate(f0, q);
    const res = new Float64Array(f.length);
    for (let i = 0; i < f.length; i++) res[i] = Math.sqrt(w[i]) * (h[i] - c.g * filter[i] * resonanceMag(f[i], f0, q));
    return { res, e: c.chi };
  };
  const found = levenberg(misfit, [best.f0, Math.log(best.q)], 100);
  const refined = evaluate(Math.min(span[1], Math.max(span[0], found.x[0])), clampQ(found.x[1]));
  if (refined.chi < best.chi) best = refined;
  return { best, evaluate };
}

/** Minimum of a unimodal function on [lo, hi] by golden section. */
function golden(fn: (x: number) => number, lo: number, hi: number, iterations = 48) {
  const k = (Math.sqrt(5) - 1) / 2;
  let a = lo, b = hi, c = b - k * (b - a), d = a + k * (b - a), fc = fn(c), fd = fn(d);
  for (let i = 0; i < iterations; i++) {
    if (fc < fd) { b = d; d = c; fd = fc; c = b - k * (b - a); fc = fn(c); }
    else { a = c; c = d; fc = fd; d = a + k * (b - a); fd = fn(d); }
  }
  return Math.min(fc, fd);
}

/** Where a profiled χ² crosses `target` going from `from` toward `edge`; the edge when it never does. */
function crossing(chi: (x: number) => number, from: number, edge: number, firstStep: number, target: number) {
  const dir = Math.sign(edge - from);
  let inside = from, step = firstStep;
  for (;;) {
    const next = from + dir * Math.min(Math.abs(edge - from), Math.abs(inside - from) + step);
    if (chi(next) > target) {
      let lo = inside, hi = next;
      for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (chi(m) > target) hi = m; else lo = m; }
      return { value: (lo + hi) / 2, edge: false };
    }
    if (next === edge) return { value: edge, edge: true };
    inside = next;
    step *= 2;
  }
}

/** f₀, Q and gain fitted to the ladder's |H| = amplitude / command, over
 *  agreeing tones of at least LADDER_MIN_PX. Weights: each tone's frame
 *  scatter, floored at 3 % of its value. Intervals: where the χ² profiled
 *  over the other parameter rises by Δχ² = 4 scaled by the reduced χ²,
 *  floored at ±0.1 % of f₀ and ±3 % of Q. The ladder fails when its χ² is
 *  no resonance's or its fine tones do not straddle f₀. */
export function fitLadder(tones: readonly LadderTone[], dotWidth = 0): LadderFit {
  const used = usedTones(tones);
  if (used.length < 5) throw new Error(`Need at least five agreeing tones of ${LADDER_MIN_PX} px or more`);
  const f = used.map(t => t.hz), h = used.map(t => t.amplitudePx! / t.ampV);
  const sd = used.map((t, i) => Math.max(toneErrorPx(t, dotWidth) / t.ampV, 0.03 * h[i], 1e-6));
  const w = sd.map(s => 1 / (s * s));
  const peak = f[h.indexOf(Math.max(...h))];
  const span: [number, number] = [Math.max(50, Math.min(...f) - 20, peak - 40), Math.max(...f) + 20];
  const { best, evaluate } = fitShape(f, h, w, span);
  const dof = used.length - 3;
  const scale = Math.max(1, best.chi / Math.max(1, dof)), target = best.chi + DELTA_CHI2 * scale;
  const lnQ: [number, number] = [Math.log(Q_SEARCH[0]), Math.log(Q_SEARCH[1])];
  const chiAtF0 = (f0: number) => golden(lnq => evaluate(f0, Math.exp(lnq)).chi, lnQ[0], lnQ[1]);
  const chiAtQ = (lnq: number) => golden(f0 => evaluate(f0, Math.exp(lnq)).chi, Math.max(span[0], best.f0 - 15), Math.min(span[1], best.f0 + 15));
  const f0Lo = crossing(chiAtF0, best.f0, span[0], 0.02, target), f0Hi = crossing(chiAtF0, best.f0, span[1], 0.02, target);
  const qLo = crossing(chiAtQ, Math.log(best.q), lnQ[0], 0.005, target), qHi = crossing(chiAtQ, Math.log(best.q), lnQ[1], 0.005, target);
  const resonanceHz = { value: best.f0, min: Math.min(best.f0 * (1 - F0_FLOOR), f0Lo.value), max: Math.max(best.f0 * (1 + F0_FLOOR), f0Hi.value) };
  const q = { value: best.q, min: Math.min(best.q * (1 - Q_FLOOR), Math.exp(qLo.value)), max: Math.max(best.q * (1 + Q_FLOOR), Math.exp(qHi.value)) };
  const fine = used.filter(t => t.fine).map(t => t.hz);
  const reduced = best.chi / Math.max(1, dof);
  const failed = reduced > LADDER_CHI2_LIMIT ? `χ²/dof ${reduced.toFixed(0)}: no resonance fits these tones`
    : !fine.length || Math.min(...fine) >= best.f0 || Math.max(...fine) <= best.f0 ? `Fine tones do not straddle f₀ ${best.f0.toFixed(1)} Hz`
    : null;
  return { resonanceHz, q, gainPxV: best.g, chi2: best.chi, dof, qEdge: qLo.edge || qHi.edge, f0Edge: f0Lo.edge || f0Hi.edge, failed };
}

/** The coarse peak the fine tones centre on: f₀ of a smooth resonance fit
 *  to the coarse tones, when it falls inside their span. */
export function coarsePeak(tones: readonly LadderTone[], dotWidth = 0) {
  const used = usedTones(tones.filter(t => !t.fine));
  if (used.length < 5) return null;
  const f = used.map(t => t.hz), h = used.map(t => t.amplitudePx! / t.ampV);
  const w = used.map((t, i) => 1 / Math.max(toneErrorPx(t, dotWidth) / t.ampV, 0.03 * h[i], 1e-6) ** 2);
  const span: [number, number] = [Math.min(...f), Math.max(...f)];
  const { best } = fitShape(f, h, w, span);
  return best.f0 > span[0] && best.f0 < span[1] ? Math.round(best.f0) : null;
}
