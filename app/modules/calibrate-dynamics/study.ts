// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Visit } from "core/Motion";
import type { Axis, Spot } from "./analysis";
import { fitPulseClock, interiorPulse } from "./clock";
import { fitAxis, fitAxisAt, RING_FLASH_AGREEMENT, type AxisFit, type Complex, type Tone } from "./plant";
import type { LadderAxis } from "./resonance";
import { STEPS, type StepId } from "./procedure";
import { usToNs } from "@lib/util/time";

export const LIVE_EYES = ["L", "R"] as const;
export const LIVE_AXES = ["x", "y"] as const;
export type LiveEye = typeof LIVE_EYES[number];
export const MAX_AMPLITUDE_V = 4;
/** Timed flashes per eye, axis and frequency. */
export const FLASHES_PER_BLOCK = 48;
/** Long ring exposures per eye, axis and frequency. */
export const RINGS_PER_BLOCK = 3;
/** Phase anchors per drive period. */
const PHASES = 8;

export const STUDY_HZ = {
  response: [10, 20, 30, 45, 60, 80, 100, 130, 160],
  quick: [10, 40, 80],
} as const;

export type LiveSettings = {
  study?: "response" | "quick";
  /** The simulated rig, optionally failing one step. */
  source?: "rig" | "sim";
  simFault?: StepId;
  autoAlign?: boolean;
  eye?: LiveEye | "both";
  /** LED PWM. */
  hz: number;
  dutyPct: number;
  /** Floor of the spot threshold, % of full scale; the frame's noise floor sets it otherwise. */
  thresholdPct: number;
  amplitudeV: number;
  /** Fovea gain: the start of Aim's search with `autoGain`, else fixed. */
  gainDb: number;
  autoGain?: boolean;
  /** Largest |volts| on either axis any commanded position may reach. */
  aimLimitV?: number;
};

export const MAX_GAIN_DB = 48;
export const DEFAULT_AIM_LIMIT_V = 20;
export const DEFAULT_LIVE_SETTINGS: Required<Omit<LiveSettings, "simFault">> = {
  study: "quick", source: "rig", autoAlign: true, eye: "both", hz: 1000, dutyPct: 1,
  thresholdPct: 3, amplitudeV: 0.5, gainDb: 14, autoGain: true, aimLimitV: DEFAULT_AIM_LIMIT_V,
};
export const aimLimitOf = (settings: LiveSettings) => settings.aimLimitV ?? DEFAULT_AIM_LIMIT_V;

export type Block = { axis: Axis; frequencyHz: number };
export type VoltagePair = { left: { x: number; y: number }; right: { x: number; y: number } };
export const NEUTRAL: VoltagePair = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };

export function measurementEyes(eye: LiveSettings["eye"]): readonly LiveEye[] {
  if (eye === undefined || eye === "both") return LIVE_EYES;
  if (eye === "L" || eye === "R") return [eye];
  throw new Error("Select left, right or both mirrors");
}

export function validateLiveSettings({ study, source, simFault, eye, hz, dutyPct, thresholdPct, amplitudeV, gainDb, aimLimitV }: LiveSettings) {
  measurementEyes(eye);
  if (source !== undefined && source !== "rig" && source !== "sim") throw new Error("Unknown rig source");
  if (simFault !== undefined && !STEPS.includes(simFault)) throw new Error("Unknown simulated fault");
  if (study !== undefined && study !== "response" && study !== "quick") throw new Error("Unknown calibration study");
  if (!(hz >= 200 && hz <= 2000 &&
      dutyPct >= 0.1 && dutyPct <= 10 && thresholdPct > 0 && thresholdPct < 100 &&
      amplitudeV >= 0.05 && amplitudeV <= MAX_AMPLITUDE_V && gainDb >= 0 && gainDb <= MAX_GAIN_DB))
    throw new Error("Check the PWM, threshold, gain and drive amplitude settings");
  if (aimLimitV !== undefined && !(aimLimitV >= 1 && aimLimitV <= 100 && amplitudeV < aimLimitV))
    throw new Error("The aim limit must exceed the drive amplitude");
}

export function studyBlocks(settings: LiveSettings): Block[] {
  return STUDY_HZ[settings.study ?? "response"].flatMap(frequencyHz =>
    LIVE_AXES.map(axis => ({ axis, frequencyHz })));
}

/** Fraction of a PWM period between successive timed exposures: the golden
 *  ratio spreads their phases evenly whatever the controller's cadence. */
export const PWM_PHASE_STEP = (Math.sqrt(5) - 1) / 2;

/** One flash per exposure: half a PWM period. */
export const flashPulseUs = (settings: LiveSettings) => Math.round(0.5e6 / settings.hz);

/** Ring exposure length at every rate: the trail then holds as many flashes
 *  at any rate, so its blur widens every ring alike; a longer one lets the
 *  lit strip around the trail pass the threshold. */
export const RING_EXPOSURE_US = 100_000;

/** Whole drive periods filling the ring exposure, or 0 when one period
 *  exceeds it or the camera's longest pulse. */
export function ringPeriods(frequencyHz: number, maxPulseUs: number) {
  const periodUs = 1e6 / frequencyHz;
  return Math.floor(Math.min(maxPulseUs, RING_EXPOSURE_US) / periodUs);
}

const median = (sorted: number[]) => sorted[Math.floor(sorted.length / 2)];

/** One of `of` arcs that together cover a drive period; their moment sums add up to one whole-period ring. */
export type Arc = { index: number; of: number };
export type VisitRole = { eye: LiveEye; kind: "flash" | "ring" | "rest"; block: number; arc?: Arc };
/** Ring timing of one eye: its longest exposure, and the arcs a period splits into when one period would clip. */
export type RingTiming = { readoutUs: number; maxPulseUs: number; arcs?: number };

/** Ring visits for one eye: whole periods in one exposure, or, split into
 *  arcs, each arc's exposure pinned to its own phase of the period. */
export function ringVisits(eye: LiveEye, base: Omit<Visit, "id" | "eye" | "dwellUs" | "cameras">, periodUs: number,
                           timing: RingTiming, originNs: bigint, nextId: () => number) {
  const arcs = timing.arcs ?? 1;
  if (arcs > 1) return Array.from({ length: arcs }, (_, index) => {
    const startUs = Math.round(index * periodUs / arcs);
    return { visit: { ...base, id: nextId(), eye, cameras: [eye], dwellUs: Math.round((index + 1) * periodUs / arcs) - startUs,
      phaseAnchorNs: originNs, codePeriodUs: periodUs, codeAnchorNs: originNs + BigInt(startUs * 1000) } as Visit,
      arc: { index, of: arcs } as Arc };
  });
  const periods = Math.floor(Math.min(timing.maxPulseUs, RING_EXPOSURE_US) / periodUs);
  if (!periods) return [];
  return [{ visit: { ...base, id: nextId(), eye, cameras: [eye], dwellUs: periods * periodUs, phaseAnchorNs: originNs } as Visit,
    arc: undefined }];
}

/** An exposure holding exactly one LED pulse's light: whatever the phase,
 *  the pulse parts it cuts at both ends add up to one pulse. */
export const onePulseUs = (hz: number) => Math.round(1e6 / hz);

/** A drive sinusoid along one axis about each eye's aim, in identity
 *  calibration: angles are volts. Flash visits step the drive phase so timed
 *  flashes cover the period, with rest visits holding the aim for one LED
 *  pulse, the still dot's shape at the flashes' gain; a ring visit exposes
 *  whole periods. */
export function blockVisits(
  block: Block, index: number, settings: LiveSettings, center: Record<LiveEye, { x: number; y: number }>,
  cameras: Record<LiveEye, RingTiming>, originNs: bigint, ring: boolean,
) {
  const periodUs = Math.round(1e6 / block.frequencyHz);
  const shape = { kind: "ring" as const, periodUs, ampRad: settings.amplitudeV, ratio: 0,
    axisRad: block.axis === "x" ? 0 : Math.PI / 2 };
  const visits: Visit[] = [];
  const roles = new Map<number, VisitRole>();
  let id = index * 64;
  for (const eye of measurementEyes(settings.eye)) {
    const settleUs = cameras[eye].readoutUs;
    const target = { volts: center[eye] };
    if (ring) {
      for (const { visit, arc } of ringVisits(eye, { target, shape, settleUs }, periodUs, cameras[eye], originNs, () => id++)) {
        visits.push(visit);
        roles.set(visit.id!, arc ? { eye, kind: "ring", block: index, arc } : { eye, kind: "ring", block: index });
      }
      continue;
    }
    visits.push({ id, eye, target, settleUs, dwellUs: onePulseUs(settings.hz), cameras: [eye] });
    roles.set(id++, { eye, kind: "rest", block: index });
    for (let k = 0; k < PHASES; k++) {
      // Odd sevenths of a sector keep the flash phases off the PWM lattice.
      const offsetUs = Math.round(periodUs * (k + (k * 3 % 7) / 7) / PHASES);
      visits.push({ id, eye, target, shape, settleUs: settleUs + Math.round((k * PWM_PHASE_STEP % 1) * 1e6 / settings.hz),
        dwellUs: flashPulseUs(settings), cameras: [eye],
        phaseAnchorNs: originNs - usToNs(offsetUs) });
      roles.set(id++, { eye, kind: "flash", block: index });
    }
  }
  return { visits, roles };
}

/** Commanded path segment, controller µs, d units. */
export type Segment = { tUs: number; durationUs: number; p0: Pt; p1: Pt; p2: Pt; p3: Pt };
type Pt = { x: number; y: number };

export type FlashObservation = {
  eye: LiveEye; block: number; exposureId: number;
  riseUs: number; fallUs: number; spot?: Spot; invalid?: string;
  segments: Segment[];
};

export type RingObservation = {
  eye: LiveEye; block: number; exposureId: number; periods: number;
  /** Covariance of lit pixels, px². */
  spread: { sxx: number; syy: number; sxy: number } | null;
  invalid?: string;
  /** Held at the aim for as long: the still dot. */
  rest?: boolean;
};

function bezier(s: Segment, t: number) {
  const u = Math.min(1, Math.max(0, (t - s.tUs) / s.durationUs)), v = 1 - u;
  const b = [v * v * v, 3 * v * v * u, 3 * v * u * u, u * u * u];
  const d = [-3 * v * v, 3 * v * v - 6 * u * v, 6 * u * v - 3 * u * u, 3 * u * u];
  const at = (k: "x" | "y") => b[0] * s.p0[k] + b[1] * s.p1[k] + b[2] * s.p2[k] + b[3] * s.p3[k];
  const rate = (k: "x" | "y") => (d[0] * s.p0[k] + d[1] * s.p1[k] + d[2] * s.p2[k] + d[3] * s.p3[k]) / s.durationUs;
  return { x: at("x"), y: at("y"), rx: rate("x"), ry: rate("y") };
}

/** Commanded drive and its rate (per µs) at controller time `t`. */
export function commandAt(segments: Segment[], t: number) {
  const s = segments.find(g => t >= g.tUs && t <= g.tUs + g.durationUs);
  return s ? bezier(s, t) : null;
}

export type ToneFit = { eye: LiveEye; axis: Axis; frequencyHz: number; h: Complex | null; ringPxV: number | null;
  flashes: number; rmsPx: number | null;
  /** The ring trail was too short against the still dot to read: the fit uses the flashes alone. */
  ringUnresolved?: boolean };
/** A ring trail resolves when its along-trail variance above the still dot's
 *  is at least this many times the still dot's own. */
export const RING_RESOLVE_RATIO = 1;
type ImageTone = Omit<ToneFit, "h"> & { image: { a: Pt; b: Pt } | null };

const solve3 = (m: number[][], v: number[]) => {
  const det = (a: number[][]) => a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
    a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const d = det(m);
  if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return null;
  return [0, 1, 2].map(c => det(m.map((row, r) => row.map((x, j) => j === c ? v[r] : x))) / d);
};

/** Spot position against drive and drive rate: p = c + a u + b u'/ω, per
 *  image axis. The drive's response is a u + b u'/ω along the image direction
 *  of the lowest frequency. */
function flashTone(rows: { spot: Spot; u: number; v: number }[]) {
  if (rows.length < 12) return null;
  const n = rows.length;
  const m = [[n, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const { u, v } of rows) {
    m[0][1] += u; m[0][2] += v; m[1][1] += u * u; m[1][2] += u * v; m[2][2] += v * v;
  }
  m[1][0] = m[0][1]; m[2][0] = m[0][2]; m[2][1] = m[1][2];
  // Coverage: the drive and its rate must both vary.
  const varU = m[1][1] / n - (m[0][1] / n) ** 2, varV = m[2][2] / n - (m[0][2] / n) ** 2;
  const amplitude2 = (varU + varV) || 1;
  if (varU < 0.1 * amplitude2 || varV < 0.1 * amplitude2) return null;
  const fit = (k: "x" | "y") => solve3(m, [
    rows.reduce((s, r) => s + r.spot[k], 0),
    rows.reduce((s, r) => s + r.spot[k] * r.u, 0),
    rows.reduce((s, r) => s + r.spot[k] * r.v, 0)]);
  const x = fit("x"), y = fit("y");
  if (!x || !y) return null;
  const rms = Math.sqrt(rows.reduce((s, r) =>
    s + (r.spot.x - x[0] - x[1] * r.u - x[2] * r.v) ** 2 + (r.spot.y - y[0] - y[1] * r.u - y[2] * r.v) ** 2, 0) / n);
  return { a: { x: x[1], y: y[1] }, b: { x: x[2], y: y[2] }, rms };
}

/** Per-frequency response of each measured eye and axis, from timed flashes
 *  and long ring exposures. */
export function measureTones(blocks: Block[], flashes: FlashObservation[], rings: RingObservation[],
                             settings: LiveSettings, dPerVolt: number) {
  const tones: ImageTone[] = [];
  const issues: string[] = [];
  const eyes = measurementEyes(settings.eye);
  for (const [index, block] of blocks.entries()) {
    const rows = flashes.filter(f => f.block === index && !f.invalid);
    let clock: ReturnType<typeof fitPulseClock> | null = null;
    try { clock = fitPulseClock(rows.map(r => ({ ...r, lit: !!r.spot })), settings.hz, settings.dutyPct); }
    catch (error) { issues.push(block.frequencyHz + " Hz " + block.axis.toUpperCase() + " · " + String((error as Error).message)); }
    const w = 2 * Math.PI * block.frequencyHz;
    for (const eye of eyes) {
      const timed = clock ? rows.filter(r => r.eye === eye && r.spot && !r.spot.rejection).flatMap(r => {
        const pulse = interiorPulse(clock!, settings.dutyPct, r.riseUs, r.fallUs);
        const command = pulse && commandAt(r.segments, pulse.pulseUs);
        if (!command) return [];
        const u = (block.axis === "x" ? command.x : command.y) / dPerVolt;
        const rate = (block.axis === "x" ? command.rx : command.ry) / dPerVolt * 1e6;
        return [{ spot: r.spot!, u, v: rate / w }];
      }) : [];
      const tone = flashTone(timed);
      const spreads = (rest: boolean, block: number | null = index) => rings
        .filter(r => r.eye === eye && (block === null || r.block === block) && r.spread && !r.invalid && !!r.rest === rest)
        .map(r => r.spread!);
      // The still dot is the same in every block: a block without its own borrows the others'.
      const own = spreads(true), still = own.length ? own : spreads(true, null);
      const stillAlong = (u: { x: number; y: number }) =>
        median(still.map(c => c.sxx * u.x * u.x + 2 * c.sxy * u.x * u.y + c.syy * u.y * u.y).sort((a, b) => a - b));
      // Along the trail a sinusoid's variance is half its squared amplitude,
      // over the still dot's; across it the moving dot is no wider.
      const excess = still.length ? spreads(false).map(c => {
        const angle = Math.atan2(2 * c.sxy, c.sxx - c.syy) / 2;
        const u = { x: Math.cos(angle), y: Math.sin(angle) };
        const along = c.sxx * u.x * u.x + 2 * c.sxy * u.x * u.y + c.syy * u.y * u.y, dot = stillAlong(u);
        return { amplitude: Math.sqrt(2 * Math.max(0, along - dot)), resolved: along - dot >= RING_RESOLVE_RATIO * dot };
      }).sort((a, b) => a.amplitude - b.amplitude) : [];
      // A trail about the still dot's size reads its length as noise: such
      // a tone keeps its flashes and drops its ring.
      const middle = excess.length ? excess[excess.length >> 1] : null;
      const resolved = !!middle?.resolved;
      const ringPxV = resolved ? middle!.amplitude / settings.amplitudeV : null;
      tones.push({ eye, axis: block.axis, frequencyHz: block.frequencyHz, ringPxV, flashes: timed.length,
        rmsPx: tone?.rms ?? null, image: tone && { a: tone.a, b: tone.b }, ...(excess.length && !resolved ? { ringUnresolved: true } : {}) });
    }
  }
  return { tones: project(tones), issues };
}

/** Projects each tone onto its axis's image direction at the lowest timed
 *  frequency, so phase and optical inversion are consistent across rates. */
function project(tones: ImageTone[]) {
  const out: ToneFit[] = [];
  for (const eye of LIVE_EYES) for (const axis of LIVE_AXES) {
    const rows = tones.filter(t => t.eye === eye && t.axis === axis).sort((a, b) => a.frequencyHz - b.frequencyHz);
    const reference = rows.find(t => t.image)?.image!.a;
    const norm = reference && Math.hypot(reference.x, reference.y);
    for (const { image: raw, ...t } of rows) {
      let h: Complex | null = null;
      if (raw && norm) {
        const e = { x: reference!.x / norm, y: reference!.y / norm };
        const alpha = raw.a.x * e.x + raw.a.y * e.y, beta = raw.b.x * e.x + raw.b.y * e.y;
        // y = G cos(φ - θ) = G cosθ u - G sinθ u'/ω: h = G e^{-jθ} = α + jβ.
        h = { re: alpha, im: beta };
      }
      out.push({ ...t, h });
    }
  }
  return out;
}

export type ChannelFit = AxisFit & { eye: LiveEye; axis: Axis };

/** Fits each eye and axis through the driver filter of the measured
 *  profile (corner 0: no filter). */
export function fitChannels(tones: ToneFit[], eyes: readonly LiveEye[], filterCornerHz: number,
                            ladder: readonly LadderAxis[] = []) {
  const channels: ChannelFit[] = [];
  const issues: string[] = [];
  /** Axes whose ladder flew but did not stand: unfitted, each with why. */
  const failures: { eye: LiveEye; axis: Axis; reason: string }[] = [];
  for (const eye of eyes) for (const axis of LIVE_AXES) {
    const rows: Tone[] = tones.filter(t => t.eye === eye && t.axis === axis);
    // The ladder's f₀ and Q, when it fitted them; the tones give gain and delay.
    // A ladder that flew but did not stand leaves the axis unfitted: never a record.
    const flown = ladder.find(l => l.eye === eye && l.axis === axis);
    const measured = flown?.fit;
    if (flown && (!measured || measured.failed)) {
      failures.push({ eye, axis, reason: measured?.failed ?? flown.issue ?? "no fit" });
      continue;
    }
    try {
      const fit = measured ? fitAxisAt(rows, filterCornerHz, measured.resonanceHz, measured.q) : fitAxis(rows, filterCornerHz);
      channels.push({ eye, axis, ...fit });
      if (fit.ringRatio !== null && Math.abs(fit.ringRatio - 1) > RING_FLASH_AGREEMENT)
        issues.push(`${eye} ${axis.toUpperCase()} · Rings read ${(100 * fit.ringRatio).toFixed(0)} % of the flashes' gain`);
    }
    catch (error) { issues.push(eye + " " + axis.toUpperCase() + " · " + (error as Error).message); }
  }
  return { channels, issues, failures };
}
