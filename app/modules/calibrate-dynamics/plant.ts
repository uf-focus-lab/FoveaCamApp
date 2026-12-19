// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Bounded, MirrorAxis, MirrorRecord } from "core/Motion";

/** The driver filter setting of the baseline profile, and the Bessel corner
 *  per Hz of setting (lib/Motion/Mirror.h). */
export const BASELINE_FILTER_HZ = 120;
export const CORNER_PER_SETTING = 0.6;

// Fifth-order Bessel poles normalised to unit delay, and the frequency scale
// of its -3 dB corner (lib/Motion/Mirror.h).
const BESSEL_REAL = 3.646738595329643;
const BESSEL_PAIRS = [[3.351956399153533, 1.742661416183199], [2.324674303181645, 3.571022920337976]] as const;
const BESSEL_CORNER = 2.42741070215263;

/** The mirror the controller assumes on a lane without a record: the
 *  datasheet resonance behind the driver filter (core Motion). */
export const NOMINAL_MIRROR = { resonanceHz: 317, q: 13 } as const;

/** Time the baseline filter's step response takes to come to rest: three of its delays. */
export const BASELINE_SETTLE_US = Math.round(3e6 * BESSEL_CORNER / (2 * Math.PI * BASELINE_FILTER_HZ * CORNER_PER_SETTING));

export type Complex = { re: number; im: number };
export type PlantAxis = { resonanceHz: number; q: number; delayUs: number; filterCornerHz: number };

const mul = (a: Complex, b: Complex): Complex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const div = (a: Complex, b: Complex): Complex => {
  const m = b.re * b.re + b.im * b.im;
  return { re: (a.re * b.re + a.im * b.im) / m, im: (a.im * b.re - a.re * b.im) / m };
};
export const magnitude = (c: Complex) => Math.hypot(c.re, c.im);

/** Tilt over drive at `hz` with unit gain, as the kernel models it. */
export function response(p: PlantAxis, hz: number): Complex {
  const w = 2 * Math.PI * hz;
  let den: Complex = { re: 1, im: 0 };
  const pole = (w0: number, zeta: number, first: boolean) => {
    const r = w / w0;
    den = mul(den, first ? { re: 1, im: r } : { re: 1 - r * r, im: 2 * zeta * r });
  };
  if (p.filterCornerHz > 0) {
    const wn = 2 * Math.PI * p.filterCornerHz / BESSEL_CORNER;
    pole(BESSEL_REAL * wn, 1, true);
    for (const [re, im] of BESSEL_PAIRS) {
      const m = Math.hypot(re, im);
      pole(m * wn, re / m, false);
    }
  }
  if (p.resonanceHz > 0) pole(2 * Math.PI * p.resonanceHz, 0.5 / p.q, false);
  const phase = -w * p.delayUs * 1e-6;
  return div({ re: Math.cos(phase), im: Math.sin(phase) }, den);
}

/** The baseline-style Bessel filter's unit step response at `tUs` after the
 *  step: 0 before it, 1 once settled. Residues of its five poles. */
export function filterStep(filterCornerHz: number, tUs: number) {
  if (tUs <= 0) return 0;
  const wn = 2 * Math.PI * filterCornerHz / BESSEL_CORNER;
  const poles: Complex[] = [{ re: -BESSEL_REAL * wn, im: 0 }];
  for (const [re, im] of BESSEL_PAIRS) poles.push({ re: -re * wn, im: im * wn }, { re: -re * wn, im: -im * wn });
  const gain = poles.reduce<Complex>((acc, p) => mul(acc, { re: -p.re, im: -p.im }), { re: 1, im: 0 });
  const t = tUs * 1e-6;
  let y = 1;
  for (const [k, p] of poles.entries()) {
    let den = p;
    for (const [j, q] of poles.entries()) if (j !== k) den = mul(den, { re: p.re - q.re, im: p.im - q.im });
    const r = div(gain, den), e = Math.exp(p.re * t);
    y += r.re * e * Math.cos(p.im * t) - r.im * e * Math.sin(p.im * t);
  }
  return y;
}

/** One measured frequency of one axis: the complex response from timed
 *  flashes (px per volt) and, when a long exposure covered whole periods, the
 *  ring's magnitude. */
export type Tone = {
  frequencyHz: number;
  /** Tilt over drive, px/V, phase lag included. */
  h: Complex | null;
  /** Long-exposure ring magnitude, px/V. */
  ringPxV: number | null;
  flashes: number;
};

export type AxisFit = {
  resonanceHz: Bounded & object;
  q: Bounded & object;
  delayUs: Bounded & object;
  /** Low-frequency gain, px/V. */
  gainPxV: number;
  rms: number;
  /** Ring gain over flash gain at the best fit; null without both. */
  ringRatio: number | null;
  /** The resonance or Q bound reaches the edge of the searched range, or
   *  rings and flashes disagree on the gain. */
  provisional: boolean;
};

/** Rings and flashes measure the same amplitude within this fraction. */
export const RING_FLASH_AGREEMENT = 0.05;

const RESONANCE_HZ: readonly [number, number] = [100, 1500];
const Q_RANGE: readonly [number, number] = [0.5, 100];
const GRID = 40;
/** Search levels, each zoomed into the previous accepted region. */
const ZOOMS = 4;
/** Δχ² of a three-sigma interval: the records bound the guard envelope. */
const DELTA_CHI2 = 9;

const logGrid = ([lo, hi]: readonly [number, number]) =>
  Array.from({ length: GRID }, (_, i) => lo * (hi / lo) ** (i / (GRID - 1)));

const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

/** Least-squares scale and delay of the measured tones against a plant
 *  without delay, and the remaining squared error. */
function residual(tones: Tone[], plant: PlantAxis) {
  const phased = tones.filter(t => t.h);
  const model = tones.map(t => response(plant, t.frequencyHz));
  // Phase left after the model, wrapped near zero, is the pure delay.
  let sw = 0, sp = 0;
  for (const [i, t] of tones.entries()) {
    if (!t.h) continue;
    const r = div(t.h, model[i]);
    const w = 2 * Math.PI * t.frequencyHz;
    sw += w * w;
    sp += -w * Math.atan2(r.im, r.re);
  }
  // A mirror cannot lead its drive.
  const delayUs = phased.length ? Math.max(0, 1e6 * sp / sw) : 0;
  const shifted = tones.map((t, i) => mul(model[i], {
    re: Math.cos(-2 * Math.PI * t.frequencyHz * delayUs * 1e-6), im: Math.sin(-2 * Math.PI * t.frequencyHz * delayUs * 1e-6) }));
  let num = 0, den = 0, ringNum = 0, ringDen = 0;
  for (const [i, t] of tones.entries()) {
    if (t.h) {
      num += t.h.re * shifted[i].re + t.h.im * shifted[i].im;
      den += shifted[i].re ** 2 + shifted[i].im ** 2;
    }
    if (t.ringPxV !== null) {
      ringNum += t.ringPxV * magnitude(model[i]);
      ringDen += magnitude(model[i]) ** 2;
    }
  }
  const gain = den > 0 ? num / den : ringNum / ringDen;
  const ringGain = ringDen > 0 ? ringNum / ringDen : gain;
  let flashError = 0, ringError = 0;
  for (const [i, t] of tones.entries()) {
    if (t.h) flashError += (t.h.re - gain * shifted[i].re) ** 2 + (t.h.im - gain * shifted[i].im) ** 2;
    if (t.ringPxV !== null) ringError += (t.ringPxV - ringGain * magnitude(model[i])) ** 2;
  }
  return { flashError, ringError, gain, ringGain: den > 0 && ringDen > 0 ? ringGain : null, delayUs };
}

/** Resonance, Q and delay of one axis, each with a two-sigma interval. The
 *  filter is known; what it hides leaves wide bounds. */
/** Relative error the plant model is trusted to: the floor of each scatter. */
const MODEL_ERROR = 0.005;

export function fitAxis(tones: Tone[], filterCornerHz: number): AxisFit {
  const usable = tones.filter(t => t.h || t.ringPxV !== null);
  if (usable.length < 3) throw new Error("Need at least three measured frequencies");
  const observations = usable.reduce((n, t) => n + (t.h ? 2 : 0) + (t.ringPxV !== null ? 1 : 0), 0);
  const dof = observations - 4;
  if (dof < 1) throw new Error("Too few observations for a resonance fit");
  const flashes = usable.filter(t => t.h).length * 2, ringCount = usable.filter(t => t.ringPxV !== null).length;
  type Cell = { resonanceHz: number; q: number } & ReturnType<typeof residual>;
  const cells: Cell[] = [];
  // Flashes and rings carry different noise: weigh each by its own scatter
  // about the best fit so far.
  const weigh = () => {
    const rough = cells.reduce((a, b) => b.flashError + b.ringError < a.flashError + a.ringError ? b : a);
    const floor = (MODEL_ERROR * rough.gain) ** 2;
    const flashVar = Math.max(rough.flashError / Math.max(1, flashes - 4), floor);
    const ringVar = Math.max(rough.ringError / Math.max(1, ringCount - 1), floor);
    const chi = (c: Cell) => c.flashError / flashVar + c.ringError / ringVar;
    const best = cells.reduce((a, b) => chi(b) < chi(a) ? b : a);
    return { best, accepted: cells.filter(c => chi(c) - chi(best) <= DELTA_CHI2) };
  };
  // Zoom the search into the accepted region until the grid resolves it.
  let f0: readonly [number, number] = RESONANCE_HZ, qs: readonly [number, number] = Q_RANGE;
  let steps = { f0: 1, q: 1 };
  for (let level = 0; level < ZOOMS; level++) {
    for (const resonanceHz of logGrid(f0)) for (const q of logGrid(qs))
      cells.push({ resonanceHz, q, ...residual(usable, { resonanceHz, q, delayUs: 0, filterCornerHz }) });
    steps = { f0: (f0[1] / f0[0]) ** (1 / (GRID - 1)), q: (qs[1] / qs[0]) ** (1 / (GRID - 1)) };
    const { accepted } = weigh();
    const around = (key: "resonanceHz" | "q", step: number, [lo, hi]: readonly [number, number]) => [
      Math.max(lo, Math.min(...accepted.map(c => c[key])) / step ** 3),
      Math.min(hi, Math.max(...accepted.map(c => c[key])) * step ** 3)] as const;
    f0 = around("resonanceHz", steps.f0, RESONANCE_HZ);
    qs = around("q", steps.q, Q_RANGE);
  }
  const { best, accepted } = weigh();
  const span = (key: "resonanceHz" | "q" | "delayUs") => {
    const values = accepted.map(c => c[key]);
    return { value: best[key], min: Math.min(...values), max: Math.max(...values) };
  };
  // The finest grid spacing bounds the resolution of the searched parameters.
  const widen = (b: { value: number; min: number; max: number }, step: number, range: readonly [number, number]) =>
    ({ ...b, min: Math.max(range[0], b.min / step), max: Math.min(range[1], b.max * step) });
  const resonanceHz = widen(span("resonanceHz"), steps.f0, RESONANCE_HZ), q = widen(span("q"), steps.q, Q_RANGE);
  const delayUs = span("delayUs");
  const edge = (b: { min: number; max: number }, [lo, hi]: readonly [number, number]) => b.min <= lo * 1.001 || b.max >= hi * 0.999;
  const ringRatio = best.ringGain === null ? null : Math.abs(best.ringGain / best.gain);
  return { resonanceHz, q, delayUs, ringRatio,
    gainPxV: Math.abs(best.gain), rms: Math.sqrt((best.flashError + best.ringError) / dof),
    provisional: edge(resonanceHz, RESONANCE_HZ) || edge(q, Q_RANGE) ||
      (ringRatio !== null && Math.abs(ringRatio - 1) > RING_FLASH_AGREEMENT) };
}

/** Lags of the tones' phase, unwrapped from the lowest frequency up. */
export function unwrappedLag(tones: Tone[]) {
  let previous = 0;
  return tones.map(t => {
    if (!t.h) return null;
    const lag = -Math.atan2(t.h.im, t.h.re);
    previous = previous + wrap(lag - previous);
    return previous;
  });
}

type Interval = { value: number; min: number; max: number };
const interval = (b: Bounded): Interval => typeof b === "number" ? { value: b, min: b, max: b }
  : { value: b.value, min: b.min ?? b.value, max: b.max ?? b.value };

/** Combine an earlier record's value with a new measurement: overlapping
 *  intervals narrow to their intersection; disjoint ones keep the new one. */
export function refineBounded(previous: Bounded, measured: Bounded): Bounded & object {
  const a = interval(previous), b = interval(measured);
  const min = Math.max(a.min, b.min), max = Math.min(a.max, b.max);
  if (min > max) return b;
  const weight = (i: Interval) => 1 / Math.max(i.max - i.min, 1e-9) ** 2;
  const value = (a.value * weight(a) + b.value * weight(b)) / (weight(a) + weight(b));
  return { value: Math.min(max, Math.max(min, value)), min, max };
}

export function refineAxis(previous: MirrorAxis, measured: MirrorAxis): MirrorAxis {
  return {
    resonanceHz: refineBounded(previous.resonanceHz, measured.resonanceHz),
    q: refineBounded(previous.q, measured.q),
    gainRadPerVolt: measured.gainRadPerVolt,
    delayUs: refineBounded(previous.delayUs, measured.delayUs),
    tiltLimitRad: previous.tiltLimitRad,
  };
}

export function refineRecord(previous: MirrorRecord | null, measured: MirrorRecord): MirrorRecord {
  if (!previous) return measured;
  return { ...measured, x: refineAxis(previous.x, measured.x), y: refineAxis(previous.y, measured.y),
    voltageLimit: previous.voltageLimit, slewVoltsPerMs: previous.slewVoltsPerMs };
}

/** A record is provisional while a resonance or Q interval spans more than
 *  a fifth of its value. */
export function provisional(record: MirrorRecord) {
  return [record.x, record.y].some(axis => [axis.resonanceHz, axis.q].some(b => {
    const i = interval(b);
    return i.max - i.min > 0.2 * i.value;
  }));
}
