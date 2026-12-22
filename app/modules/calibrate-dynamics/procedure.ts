// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Visit } from "core/Motion";
import type { Axis, Spot } from "./analysis";
import type { DynamicsRaster } from "./types";
import { measurementEyes, PWM_PHASE_STEP, ringPeriods, ringVisits, type Arc, type LiveEye, type LiveSettings, type RingTiming, type VoltagePair } from "./study";
import { usToNs } from "@lib/util/time";

export const STEPS = ["aim", "pattern", "axes", "scan", "fit", "verify"] as const;
export type StepId = typeof STEPS[number];
export type StepState = "locked" | "active" | "passed" | "failed";
export type View = LiveEye | "C";
export type Pt = { x: number; y: number };
export type Box = { x: number; y: number; width: number; height: number };

export const lockedSteps = (): Record<StepId, StepState> =>
  ({ aim: "locked", pattern: "locked", axes: "locked", scan: "locked", fit: "locked", verify: "locked" });

/** Sample of a commanded or intended path, controller µs, volts. */
export type PathSample = { tUs: number; x: number; y: number };

const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const norm = (a: Pt) => Math.hypot(a.x, a.y);
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN;
};

// ---- Zoom ---------------------------------------------------------------

/** A sensor window shown enlarged: its box in sensor pixels and the size
 *  of the published image. The box may reach past the frame; that part is dark. */
export type Zoom = { x: number; y: number; width: number; height: number; outWidth: number; outHeight: number };

/** A box centred on `center` holding ±`half` sensor pixels on each axis at
 *  the published aspect `outWidth`:`outHeight`. */
export function zoomAround(center: Pt, half: Pt, outWidth: number, outHeight: number): Zoom {
  const aspect = outWidth / outHeight;
  const width = Math.max(8, 2 * half.x, 2 * half.y * aspect), height = width / aspect;
  return { x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2), width: Math.round(width),
    height: Math.round(height), outWidth, outHeight };
}

/** A sensor point in the published image of `zoom`. */
export const zoomed = (zoom: Zoom, p: Pt): Pt =>
  ({ x: (p.x - zoom.x) * zoom.outWidth / zoom.width, y: (p.y - zoom.y) * zoom.outHeight / zoom.height });

// ---- Aim ----------------------------------------------------------------

/** Tolerance ring radius as a fraction of the shorter image side: the
 *  mirrors centre the LED themselves under auto alignment; by hand the LED
 *  only needs room for the drive. */
export const AIM_TOLERANCE = { auto: 0.05, manual: 0.3 } as const;
/** Consecutive frames inside the ring before Aim passes. */
export const AIM_STABLE_FRAMES = 3;

/** `busy`: the wide scene changes so much between frames that no flash stands out. */
export type AimRejection = "none" | "dim" | "saturated" | "multiple" | "edge" | "busy";
export type FrameEdge = "left" | "right" | "top" | "bottom";
export type AimView = {
  width: number; height: number;
  /** Published image pixels per sensor pixel. */
  scale: number;
  /** Null: the view has no centre tolerance (the wide view). */
  tolerancePx: number | null;
  spot: Pt | null;
  /** Every spot when several compete. */
  candidates: Pt[];
  /** A blob above the noise floor alone, when no spot clears the threshold. */
  faint: Pt | null;
  /** Peak counts of the spot over full scale. */
  level: number | null;
  /** Frame edge the clipped spot touches. */
  edge: FrameEdge | null;
  rejection: AimRejection | null;
  inside: boolean;
  stable: number;
};
/** How the auto-align search ended: aimed, the LED not seen on any pose
 *  inside the aim limit, or the only poses that see it lie beyond the limit. */
export type AimSearch = "searching" | "aimed" | "not-found" | "outside-limit";
export type AimPicture = {
  views: Partial<Record<View, AimView>>;
  /** The pose commanded now, volts. */
  pose: VoltagePair | null;
  search: AimSearch | null;
  /** Largest |volts| on either axis any commanded position may reach. */
  limitV: number;
  /** Fovea gain in use, dB. */
  gainDb: Partial<Record<LiveEye, number>>;
  /** The wide search's measured contrast, for the tile's tooltip. */
  wideDetail: string | null;
  /** Volts left between each eye's pose and the aim limit on each axis;
   *  `short` when the drive of Axes, Scan and Verify will not fit. */
  room: Partial<Record<LiveEye, AimRoom>>;
  /** One verdict over every camera when they disagree on the same cause. */
  situation: AimSituation | null;
  /** Per measured eye, the wide-view outline of what its mirror can reach
   *  under the aim limit for an LED at infinity, wide-image px; null
   *  without auto alignment. */
  wideReach: Partial<Record<LiveEye, Pt[]>> | null;
  /** Volts each measured eye's aim pose needs (`lo` = `hi` once the LED's
   *  distance is known, else the span over the searched distances). */
  needs?: Partial<Record<LiveEye, { lo: number; hi: number }>>;
  /** Eyes the search could not aim; the others stay aimed. */
  unaimed?: LiveEye[];
};
/** Several LEDs: any camera sees more than one. Not flashing: the wide
 *  flicker search finds nothing while a fovea sees a steady spot. */
export type AimSituation = "several-leds" | "not-flashing";

export function aimSituation(picture: Pick<AimPicture, "views">, eyes: readonly LiveEye[], wideSearched: boolean): AimSituation | null {
  const views = [picture.views.C, ...eyes.map(eye => picture.views[eye])];
  if (views.some(v => v?.rejection === "multiple")) return "several-leds";
  const wide = picture.views.C;
  if (wideSearched && wide && !wide.spot && wide.rejection !== "busy" && eyes.some(eye => picture.views[eye]?.spot))
    return "not-flashing";
  return null;
}
export type AimRoom = { x: number; y: number; needV: number; short: boolean };

/** Room each axis leaves under the limit at `pose` for a drive of `needV`. */
export function aimRoom(pose: Pt, limitV: number, needV: number): AimRoom {
  const x = limitV - Math.abs(pose.x), y = limitV - Math.abs(pose.y);
  return { x, y, needV, short: Math.min(x, y) < needV };
}
export type Sight = { spots: Spot[]; faint: Pt | null };

export function aimTolerancePx(width: number, height: number, auto: boolean) {
  return Math.min(width, height) * AIM_TOLERANCE[auto ? "auto" : "manual"];
}

export function nearestEdge(p: Pt, width: number, height: number): FrameEdge {
  const gaps: [FrameEdge, number][] = [["left", p.x], ["right", width - 1 - p.x], ["top", p.y], ["bottom", height - 1 - p.y]];
  return gaps.reduce((a, b) => b[1] < a[1] ? b : a)[0];
}

/** One fovea frame against the tolerance ring. */
/** Spots seen within `px` of a spot in the previous frame: a lit LED stays,
 *  noise moves. Without a previous frame every spot counts. */
/** Spots within `radiusPx` of a brighter one are its bloom or glare: one
 *  source. Keeps the brightest of each cluster. */
export function mergeBloom<S extends Pt & { peak?: number }>(spots: S[], radiusPx: number) {
  const kept: S[] = [];
  for (const spot of [...spots].sort((a, b) => (b.peak ?? 0) - (a.peak ?? 0)))
    if (!kept.some(k => Math.hypot(k.x - spot.x, k.y - spot.y) <= radiusPx)) kept.push(spot);
  return kept;
}
/** A bloom radius, as a fraction of the shorter image side. */
export const BLOOM_FRACTION = 0.1;
export const bloomPx = (size: { width: number; height: number }) => BLOOM_FRACTION * Math.min(size.width, size.height);

export function persistentSpots<S extends Pt>(spots: S[], previous: Pt[] | undefined, px = PERSIST_PX) {
  if (!previous) return spots;
  return spots.filter(s => previous.some(q => Math.hypot(q.x - s.x, q.y - s.y) <= px));
}
export const PERSIST_PX = 4;

export function judgeSight({ spots, faint }: Sight, full: number,
                           size: { width: number; height: number; scale: number }, tolerancePx: number,
                           previous?: AimView): AimView {
  const { width, height } = size;
  const one = spots.length === 1 ? spots[0] : null;
  const rejection: AimRejection | null = spots.length > 1 ? "multiple" : !one
    ? faint ? "dim" : "none"
    : one.rejection === "edge" ? "edge" : one.rejection === "saturated" ? "saturated" : null;
  const spot = one && { x: one.x, y: one.y };
  const inside = !rejection && !!spot && Math.hypot(spot.x - width / 2, spot.y - height / 2) <= tolerancePx;
  return {
    ...size, tolerancePx, spot, rejection, inside,
    candidates: rejection === "multiple" ? spots.map(({ x, y }) => ({ x, y })) : [],
    faint: rejection === "dim" ? faint : null,
    level: one ? one.peak / full : null,
    edge: rejection === "edge" && spot ? nearestEdge(spot, width, height) : null,
    stable: inside ? (previous?.stable ?? 0) + 1 : 0,
  };
}

export function aimPassed(picture: AimPicture, eyes: readonly LiveEye[], auto: boolean) {
  const wide = picture.views.C;
  return eyes.every(eye => (picture.views[eye]?.stable ?? 0) >= AIM_STABLE_FRAMES) &&
    (!auto || (!!wide?.spot && !wide.rejection && picture.search === "aimed"));
}

/** Spot peak, over full scale, Aim's gain search settles between. */
export const AIM_LEVEL = { low: 0.2, high: 0.85 } as const;

/** The gain change, dB, that moves a view's spot toward AIM_LEVEL: down
 *  from saturation, up from a faint blob; nothing without an LED. */
export function gainStep(view: AimView): number {
  if (view.rejection === "saturated") return -6;
  if (view.rejection === "dim") return 6;
  if (view.level === null) return 0;
  if (view.level < AIM_LEVEL.low) return 4;
  if (view.level > AIM_LEVEL.high) return -3;
  return 0;
}

// ---- Pattern ------------------------------------------------------------

/** Drive phase each side of the rising zero crossing the smear exposes. */
export const PATTERN_HALF_SPAN_RAD = 0.86;
/** Dot pitch at the edges of the smear, in static dot lengths. */
export const PATTERN_PITCH_DOTS = 2.5;
/** Dots the sweep aims for and the fewest Pattern judges. */
export const PATTERN_TARGET_DOTS = 5;
export const PATTERN_MIN_DOTS = 4;
/** Held exposures for the pulse clock, as in a scan block. */
export const PATTERN_CLOCK_FLASHES = 96;
export const PATTERN_GOALS = { probe: 3, smear: 2, clock: PATTERN_CLOCK_FLASHES } as const;
/** Probe offsets, as fractions of the probe reach: swept up then down so
 *  any hysteresis averages out. */
export const PROBE_STEPS = [-1, -0.5, 0, 0.5, 1, 1, 0.5, 0, -0.5, -1] as const;
/** Measured frequency within this fraction of the setting. The smear's
 *  own reading carries the modelled sweep gain's error; the pulse clock,
 *  when it locks, is exact. */
export const PATTERN_HZ_TOLERANCE = 0.03;
/** Measured duty above the setting by more than this many percentage
 *  points: long dots. Dot length is resolved to about one blur width. */
export const PATTERN_DUTY_TOLERANCE_PP = 10;
/** A dot sits under its tick within this fraction of the pitch. */
const TICK_MATCH = 0.25;
/** Fraction of a period kept clear of each shutter edge. */
const EDGE_GUARD = 0.1;
/** LED periods kept clear of each shutter edge: a pulse the shutter may cut does not count. */
const edgeGuardPeriods = (dutyPct: number) => dutyPct / 200 + EDGE_GUARD;
/** A smear exposure whose counted span, inside both edge guards, is exactly `dots` LED periods:
 *  it holds `dots` whole pulses whatever their phase. */
export const patternExposureUs = (dots: number, ledHz: number, dutyPct: number) =>
  Math.round((dots + 2 * edgeGuardPeriods(dutyPct)) * 1e6 / ledHz);
/** A spot farther across the sweep line than this many static dot widths, or
 *  this many px, is stray light, never a pulse of the swept dot. */
const OFF_LINE_WIDTHS = 4;
const OFF_LINE_MIN_PX = 4;
/** A region longer than this many pitches is a continuous line. */
const CONTINUOUS_PITCHES = 3;
/** A smear spanning less than this fraction of its intended travel did not move. */
const STILL_FRACTION = 0.25;
/** Static dot length over the blur's sigma along the sweep. */
const DOT_SIGMAS = 4;

/** low and high are the probe's ends, step its inner offsets. */
export type PatternRole = "low" | "high" | "step" | "smear" | "swing" | "clock";
export type PatternVerdict = "ok" | "clipped" | "saturated" | "continuous" | "off-comb" | "long-dots" | "missing" | "clock" |
  "still" | "unresolvable" | "too-bright" | "too-dim" | "no-pitch";

/** The LED duties, at the pulse brightness Pattern saw, the run can measure:
 *  above `min` one pulse clears detection at the camera's highest gain, so
 *  the pulse clock locks; below `max` the slowest ring's turning point,
 *  where pulses pile on one dot, stays under full scale at the least gain.
 *  Brightness scales with duty at a fixed PWM. */
export type DutyWindow = { min: number; max: number };
/** Pulses that land within one dot of a sinusoid's turning point. */
export function apexPulses(pwmHz: number, driveHz: number, amplitudePx: number, dotSigmaPx: number) {
  const perPeriod = pwmHz / driveHz;
  if (!(amplitudePx > 0)) return perPeriod;
  const dwellPeriods = 2 * Math.sqrt(2 * Math.max(dotSigmaPx, 0.5) / amplitudePx) / (2 * Math.PI);
  return Math.max(1, Math.min(perPeriod, dwellPeriods * perPeriod));
}
/** Peak over full scale a detected pulse must reach. */
export const DETECT_LEVEL = 0.05;
export function dutyWindow({ dutyPct, pulseLevel, gainDb, gainRange, apex }: { dutyPct: number; pulseLevel: number;
  gainDb: number; gainRange: { min: number; max: number }; apex: number }): DutyWindow | null {
  if (!(pulseLevel > 0)) return null;
  const at = (db: number) => pulseLevel * 10 ** ((db - gainDb) / 20);
  return { min: dutyPct * DETECT_LEVEL / at(gainRange.max), max: dutyPct / (at(gainRange.min) * apex * APEX_OVERLAP) };
}
/** Fraction of the stacked pulses' peaks a turning point's sum reaches. */
const APEX_OVERLAP = 0.5;
export type PatternDot = Pt & { lengthPx: number; matched: boolean; rejection?: Spot["rejection"] };
/** A predicted pulse position; `hit` when a dot sits under it. */
export type PatternTick = Pt & { hit: boolean };
/** A sweep fast enough to part the dots: its rate, commanded amplitude,
 *  exposure, and the dots it should show. */
export type PatternSweep = { hz: number; amplitudeV: number; periodUs: number; exposureUs: number; dots: number;
  /** Commanded x the sweep swings around, volts: the aim, moved away from
   *  the limit just enough for the swing to fit. */
  centerV: number };
/** Why no sweep resolves this LED: too little travel inside the aim limit,
 *  or a rate the lane cannot drive; `suggestedHz` is a PWM it could. */
export type Unresolved = { limit: "travel" | "speed"; suggestedHz: number | null };
/** Commanded swing amplitude, volts, that shows PATTERN_MIN_DOTS dots. */
export function patternNeedV({ pwmHz, pxPerV, dotPx, filterGain }: { pwmHz: number; pxPerV: number; dotPx: number;
  filterGain: (hz: number) => number }) {
  const pitch0 = PATTERN_PITCH_DOTS * Math.max(dotPx, 1) / Math.cos(PATTERN_HALF_SPAN_RAD);
  const mirrorPx = PATTERN_MIN_DOTS * pitch0 / (2 * PATTERN_HALF_SPAN_RAD);
  const hz = pitch0 * pwmHz / (2 * Math.PI * mirrorPx);
  return mirrorPx / (pxPerV * filterGain(hz));
}
/** Where the sweep sits on the x axis, volts: the aim limit, the aim, the
 *  x range over which the dots stay in frame, the commanded swing (null
 *  when none fits) and the swing the dots would need. */
export type SweepRoom = { limitV: number; aimV: number; frameV: [number, number]; spanV: [number, number] | null; neededV: number;
  /** The needed swing where it would sit, even past the limit. */
  neededSpanV: [number, number] };
export type PatternView = {
  /** Crop of the sensor image the published strip shows. */
  box: Box;
  ticks: PatternTick[];
  dots: PatternDot[];
  /** Static exposures at the ends of the sweep, strip pixels. */
  ends: [Pt, Pt] | null;
  /** The pulse clock when it locked, else the smear's own reading. */
  measuredHz: number | null;
  /** The smear's reading through the modelled sweep gain. */
  smearHz: number | null;
  /** Sweep gain modelled, and measured where the clock fixes the rate. */
  sweepGain: { model: number; measured: number | null } | null;
  /** Measured duty; when `dutyAtMost`, only a bound: the dots are no
   *  longer than the static dot's resolution allows to see. */
  dutyPct: number | null;
  dutyAtMost: boolean;
  matched: number;
  expected: number;
  verdict: PatternVerdict;
  sweep: PatternSweep | null;
  unresolved: Unresolved | null;
  room: SweepRoom | null;
  /** Image travel per x volt from the held probes, signed along sensor x. */
  pxPerV: Pt | null;
  swingCheck?: SwingCheck | null;
  /** That travel's standard error, % of it. */
  probeSpreadPct?: number | null;
  /** The LED duties this brightness supports, %. */
  dutyWindow?: DutyWindow | null;
};
export type PatternPicture = { eyes: Partial<Record<LiveEye, PatternView>>; clockHz: number | null;
  /** Why the pulse clock did not lock. */
  clockIssue?: string | null };

/** An exposure that always holds one whole PWM period. */
export const heldExposureUs = (hz: number) => Math.ceil(1.1e6 / hz);
/** Held offsets either side of the aim that give the image scale: half the
 *  drive, which the Axes box will span anyway, volts. */
export const patternProbeV = (center: Pt, envelopeV: number, amplitudeV: number) =>
  Math.max(0, Math.min(amplitudeV, envelopeV - Math.abs(center.x)));

/** The image line through held probe spots against their offsets: the
 *  position at offset u, the image travel per volt and its standard error
 *  as a percentage of the travel. */
export function fitProbe(points: { offsetV: number; spot: Pt }[]) {
  const n = points.length;
  if (n < 3) return null;
  const mu = points.reduce((s, p) => s + p.offsetV, 0) / n;
  const suu = points.reduce((s, p) => s + (p.offsetV - mu) ** 2, 0);
  if (!(suu > 0)) return null;
  const line = (k: "x" | "y") => {
    const mean = points.reduce((s, p) => s + p.spot[k], 0) / n;
    const slope = points.reduce((s, p) => s + (p.offsetV - mu) * (p.spot[k] - mean), 0) / suu;
    return { mean, slope, residual: points.reduce((s, p) => s + (p.spot[k] - mean - slope * (p.offsetV - mu)) ** 2, 0) };
  };
  const x = line("x"), y = line("y");
  const pxPerV = { x: x.slope, y: y.slope }, travel = Math.hypot(x.slope, y.slope);
  const sigma = Math.sqrt((x.residual + y.residual) / Math.max(1, 2 * n - 4));
  return { pxPerV, at: (u: number): Pt => ({ x: x.mean + x.slope * (u - mu), y: y.mean + y.slope * (u - mu) }),
    spreadPct: travel > 0 ? 100 * sigma / Math.sqrt(suu) / travel : null };
}

/** Fraction of the swing the exposed window covers either side of the crossing. */
const WINDOW_SPAN = Math.sin(PATTERN_HALF_SPAN_RAD);

/** The largest swing amplitude, volts, that fits on x: the whole swing stays
 *  within ±limitV, and the exposed window (centre ± WINDOW_SPAN·A) stays
 *  within `frameV` of the aim so the dots land in frame. The centre may move
 *  off the aim toward the middle of the range. */
export function smearRoom(aimV: number, limitV: number, frameV: number) {
  const free = Math.max(0, limitV - Math.abs(aimV));
  const unshifted = Math.min(free, frameV / WINDOW_SPAN);
  // Past `free` the centre moves by A − free, which the window spends from the frame.
  const shifted = Math.min(limitV, (frameV + free) / (1 + WINDOW_SPAN));
  return Math.max(0, unshifted, shifted > free ? shifted : 0);
}

/** The swing centre for amplitude `amplitudeV`: the aim, or the nearest
 *  point to it where the swing stays within ±limitV. */
export function smearCentre(aimV: number, limitV: number, amplitudeV: number) {
  const edge = Math.max(0, limitV - amplitudeV);
  return Math.min(edge, Math.max(-edge, aimV));
}

/** Pixels from `from` along unit `dir` to the edge of a `size` frame. */
export function rayToEdge(from: Pt, dir: Pt, size: { width: number; height: number }) {
  const along = (p: number, d: number, extent: number) => d > 1e-9 ? (extent - 1 - p) / d : d < -1e-9 ? -p / d : Infinity;
  return Math.max(0, Math.min(along(from.x, dir.x, size.width), along(from.y, dir.y, size.height)));
}

/** Static dot length along the sweep from a held spot's blur. */
export const staticDotPx = (variances: number[]) =>
  DOT_SIGMAS * Math.sqrt(Math.max(0, variances.reduce((a, b) => a + b, 0) / Math.max(1, variances.length)));

/** The sweep whose dot pitch across the exposed crossing stays above
 *  PATTERN_PITCH_DOTS static dot lengths: pitch = 2π·f·A·k/f_pwm at the
 *  crossing for a mirror amplitude A and k px/V. The amplitude is the
 *  smallest that shows PATTERN_TARGET_DOTS across ±φ, within `roomV`; the
 *  rate follows from the pitch. The exposure starts a little before −φ, by
 *  the edge guards, so those dots always clear them (patternExposureUs).
 *  `filterGain` is the mirror amplitude over the commanded one at a rate. */
export function patternSweep({ pwmHz, pxPerV, dotPx, dutyPct, roomV, slewVPerMs, filterGain }: {
  pwmHz: number; pxPerV: number; dotPx: number; dutyPct: number; roomV: number; slewVPerMs: number | null; filterGain: (hz: number) => number;
}): Omit<PatternSweep, "centerV"> | Unresolved {
  const phi = PATTERN_HALF_SPAN_RAD;
  const pitch0 = PATTERN_PITCH_DOTS * Math.max(dotPx, 1) / Math.cos(phi);
  let mirrorPx = PATTERN_TARGET_DOTS * pitch0 / (2 * phi);
  let hz = pitch0 * pwmHz / (2 * Math.PI * mirrorPx);
  let amplitudeV = mirrorPx / (pxPerV * filterGain(hz));
  if (amplitudeV > roomV) {
    amplitudeV = roomV;
    for (let i = 0; i < 4; i++) {
      mirrorPx = amplitudeV * pxPerV * filterGain(hz);
      hz = pitch0 * pwmHz / (2 * Math.PI * mirrorPx);
    }
  }
  const dots = Math.floor(2 * phi * mirrorPx / pitch0 + 1e-9);
  if (!(pxPerV > 0) || dots < PATTERN_MIN_DOTS) return { limit: "travel", suggestedHz: null };
  const peakVPerMs = 2 * Math.PI * hz * amplitudeV / 1000;
  if (slewVPerMs !== null && peakVPerMs > slewVPerMs)
    return { limit: "speed", suggestedHz: Math.floor(0.9 * pwmHz * slewVPerMs / peakVPerMs / 10) * 10 };
  const periodUs = Math.round(1e6 / hz);
  return { hz: 1e6 / periodUs, amplitudeV, periodUs, exposureUs: patternExposureUs(dots, pwmHz, dutyPct), dots };
}

export type PatternVisitRole = { eye: LiveEye; role: PatternRole; offsetV?: number };
type PatternPlan = { visits: Visit[]; roles: Map<number, PatternVisitRole> };

function patternPlan() {
  const plan: PatternPlan = { visits: [], roles: new Map() };
  let id = 0;
  const add = (eye: LiveEye, role: PatternRole, settleUs: number, visit: Omit<Visit, "id" | "eye" | "cameras" | "settleUs">,
               offsetV?: number) => {
    plan.visits.push({ id, eye, cameras: [eye], settleUs, ...visit });
    plan.roles.set(id++, offsetV === undefined ? { eye, role } : { eye, role, offsetV });
  };
  return { plan, add };
}

/** Held exposures either side of each aim for the image scale and the
 *  static dot, and held half-period flashes for the pulse clock. */
export function patternProbeVisits(settings: LiveSettings, center: Record<LiveEye, Pt>, probeV: Record<LiveEye, number>,
                                   settleUs: Record<LiveEye, number>) {
  const { plan, add } = patternPlan();
  for (const eye of measurementEyes(settings.eye)) {
    const at = (dx: number) => ({ volts: { x: center[eye].x + dx, y: center[eye].y } });
    for (const k of PROBE_STEPS) {
      const offsetV = k * probeV[eye];
      add(eye, k === -1 ? "low" : k === 1 ? "high" : "step", settleUs[eye], { target: at(offsetV), dwellUs: heldExposureUs(settings.hz) },
        offsetV);
    }
    for (let k = 0; k < 8; k++)
      add(eye, "clock", settleUs[eye] + Math.round((k * PWM_PHASE_STEP % 1) * 1e6 / settings.hz),
        { target: at(0), dwellUs: Math.round(0.5e6 / settings.hz) });
  }
  return plan;
}

/** One smear per eye across the rising crossing of its x sinusoid. */
export function patternSmearVisits(sweeps: Partial<Record<LiveEye, PatternSweep>>, center: Record<LiveEye, Pt>,
                                   settleUs: Record<LiveEye, number>, originNs: bigint,
                                   swingPeriods: Partial<Record<LiveEye, number>> = {}) {
  const { plan, add } = patternPlan();
  for (const eye of LIVE_EYES_ORDER) {
    const sweep = sweeps[eye];
    if (!sweep) continue;
    const { periodUs, exposureUs } = sweep;
    // x = A cos 2πφ rises through zero at φ = 3/4. The window closes φ past it (smearCrossingUs);
    // the edge guards lengthen it at its start, so the swing that follows keeps its timing.
    const closeUs = 0.75 * periodUs + smearCloseUs(periodUs);
    const openNs = originNs + usToNs(closeUs - exposureUs);
    add(eye, "smear", settleUs[eye], { target: { volts: { x: sweep.centerV, y: center[eye].y } }, dwellUs: exposureUs, phaseAnchorNs: originNs,
      codePeriodUs: periodUs, codeAnchorNs: openNs,
      shape: { kind: "ring", periodUs, ampRad: sweep.amplitudeV, ratio: 0, axisRad: 0 } });
    // The same sinusoid over whole periods: its spread is the image swing.
    const periods = swingPeriods[eye];
    if (periods) add(eye, "swing", settleUs[eye], { target: { volts: { x: sweep.centerV, y: center[eye].y } },
      dwellUs: periods * periodUs, phaseAnchorNs: originNs,
      shape: { kind: "ring", periodUs, ampRad: sweep.amplitudeV, ratio: 0, axisRad: 0 } });
  }
  return plan;
}
const LIVE_EYES_ORDER = ["L", "R"] as const;
/** How long after the rising crossing a smear closes. */
const smearCloseUs = (periodUs: number) => PATTERN_HALF_SPAN_RAD * periodUs / (2 * Math.PI);
/** When a smear's sweep rose through its centre, from the exposure's close. */
export const smearCrossingUs = (fallUs: number, periodUs: number) => fallUs - smearCloseUs(periodUs);

/** Most whole sweep periods a swing exposure covers; a swing too bright at
 *  the least gain covers fewer. */
export const SWING_PERIODS = 4;
/** LED pulses one sweep period holds at least. */
const PULSES_PER_PERIOD_MIN = 5;
/** The sweep moved to the nearest rate at which one sweep period holds a
 *  whole number of LED periods: a swing exposure of any whole number of
 *  periods then samples the sinusoid at equally spaced phases, so its
 *  spread is exactly the swing's. */
export function lockSweepToPulses(sweep: Omit<PatternSweep, "centerV">, ledHz: number, dutyPct: number): Omit<PatternSweep, "centerV"> {
  const pulses = Math.max(PULSES_PER_PERIOD_MIN, Math.round(ledHz / sweep.hz));
  const periodUs = Math.round(1e6 * pulses / ledHz);
  return { ...sweep, hz: 1e6 / periodUs, periodUs, exposureUs: patternExposureUs(sweep.dots, ledHz, dutyPct) };
}


function interpolate(path: PathSample[], t: number, key: "x" | "y") {
  if (!path.length || t < path[0].tUs || t > path.at(-1)!.tUs) return null;
  let i = 1;
  while (i < path.length - 1 && path[i].tUs < t) i++;
  const a = path[i - 1], b = path[i];
  return b.tUs === a.tUs ? a[key] : a[key] + (b[key] - a[key]) * (t - a.tUs) / (b.tUs - a.tUs);
}

/** Time-uniform mean and variance of a path over [riseUs, fallUs], or
 *  null where the path does not cover the window. */
export function pathMoments(path: PathSample[], riseUs: number, fallUs: number, key: "x" | "y" = "x") {
  const steps = 1000;
  let sum = 0, squares = 0;
  for (let i = 0; i < steps; i++) {
    const v = interpolate(path, riseUs + (i + 0.5) * (fallUs - riseUs) / steps, key);
    if (v === null) return null;
    sum += v; squares += v * v;
  }
  const mean = sum / steps;
  return { mean, variance: Math.max(0, squares / steps - mean * mean) };
}

/** Amplitude of the `hz` sinusoid in a path's samples over [riseUs, fallUs]. */
export function pathAmplitude(path: PathSample[], hz: number, riseUs: number, fallUs: number, key: "x" | "y" = "x") {
  const w = 2 * Math.PI * hz / 1e6;
  const rows = path.filter(p => p.tUs >= riseUs && p.tUs <= fallUs).map(p => [1, Math.sin(w * p.tUs), Math.cos(w * p.tUs), p[key]]);
  if (rows.length < 4) return null;
  const m = [0, 1, 2].map(i => [0, 1, 2].map(j => rows.reduce((a, r) => a + r[i] * r[j], 0)));
  const v = [0, 1, 2].map(i => rows.reduce((a, r) => a + r[i] * r[3], 0));
  const coef = solveLinear(m, v);
  return coef ? Math.hypot(coef[1], coef[2]) : null;
}

function solveLinear(m: number[][], v: number[]) {
  const a = m.map((row, i) => [...row, v[i]]), n = v.length;
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[pivot][c])) pivot = r;
    if (Math.abs(a[pivot][c]) < 1e-12) return null;
    [a[c], a[pivot]] = [a[pivot], a[c]];
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = a[r][c] / a[c][c];
      for (let k = c; k <= n; k++) a[r][k] -= f * a[c][k];
    }
  }
  return a.map((row, i) => row[n] / row[i]);
}

/** Image amplitude of the smear's sinusoid from whole-swing exposures.
 *  With `pulseAmplitudePx`, the swing's amplitude fitted from its pulse
 *  places, scaled by the smear's path amplitude over the swing's. Without
 *  it, each swing's spread along the sweep less the still dot's, over the
 *  variance its reported mirror path has over the same shutter window, is
 *  the image scale; a window of whole steady periods reduces to √(2 Δσ²).
 *  Without paths the image amplitude stands. */
export function swingAmplitude(swings: { along: number; side: { riseUs: number; fallUs: number; mirror: PathSample[] } }[],
                               stillAlong: number, smear: { riseUs: number; fallUs: number; mirror: PathSample[] }, hz: number,
                               pulseAmplitudePx: number | null = null) {
  const smearAmplitude = pathAmplitude(smear.mirror, hz, smear.riseUs - 0.5e6 / hz, smear.fallUs + 0.5e6 / hz);
  const reads = swings.flatMap(({ along, side }) => {
    const excess = along - stillAlong;
    if (!(excess > 0) && pulseAmplitudePx === null) return [];
    const path = pathMoments(side.mirror, side.riseUs, side.fallUs);
    const swingPath = pathAmplitude(side.mirror, hz, side.riseUs, side.fallUs);
    const periods = (side.fallUs - side.riseUs) * hz / 1e6;
    const pathShare = path && smearAmplitude ? path.variance / (smearAmplitude * smearAmplitude / 2) : null;
    if (pulseAmplitudePx !== null)
      return [{ amplitudePx: swingPath && smearAmplitude ? pulseAmplitudePx * smearAmplitude / swingPath : pulseAmplitudePx, pathShare, periods }];
    const scale = path && path.variance > 0 && smearAmplitude ? Math.sqrt(excess / path.variance) : null;
    return [{ amplitudePx: scale ? scale * smearAmplitude! : Math.sqrt(2 * excess), pathShare, periods }];
  }).sort((a, b) => a.amplitudePx - b.amplitudePx);
  return reads.length ? reads[reads.length >> 1] : null;
}

/** A swing's light summed across the sweep: bin i holds the light, above
 *  `background`, at `i - reach` px along `e` from `center`, within `across` px of the line. */
export function swingProfile({ width, height, pixels }: DynamicsRaster, center: Pt, e: Pt, reach: number, across: number,
                             background: number, into?: Float64Array, sites?: readonly number[]) {
  const bins = into ?? new Float64Array(2 * Math.ceil(reach) + 1);
  const r = (bins.length - 1) / 2, extent = Math.abs(e.x) * r + Math.abs(e.y) * across + Math.abs(e.y) * r + Math.abs(e.x) * across;
  const x0 = Math.max(0, Math.floor(center.x - extent)), x1 = Math.min(width - 1, Math.ceil(center.x + extent));
  const y0 = Math.max(0, Math.floor(center.y - extent)), y1 = Math.min(height - 1, Math.ceil(center.y + extent));
  const inside = (x: number, y: number) => Math.abs(-(x - center.x) * e.y + (y - center.y) * e.x) <= across;
  const base = sites ?? [background, background, background, background];
  const gain = sites ? siteGains(pixels, width, base, x0, x1, y0, y1, inside) : [1, 1, 1, 1];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (!inside(x, y)) continue;
    const i = Math.round((x - center.x) * e.x + (y - center.y) * e.y + r);
    const site = ((y & 1) << 1) | (x & 1);
    if (i >= 0 && i < bins.length) bins[i] += (pixels[y * width + x] - base[site]) / gain[site];
  }
  return bins;
}

/** A colour filter array's sites see the LED at different gains: each 2 × 2
 *  site's share of the light in the region, over their mean. The light
 *  spreads over several pixels, so every site samples the same dot. A mono
 *  sensor reads 1 everywhere; too little light, or a site without any, reads 1. */
function siteGains(pixels: ArrayLike<number>, width: number, base: readonly number[], x0: number, x1: number, y0: number, y1: number,
                   inside: (x: number, y: number) => boolean) {
  const sum = [0, 0, 0, 0], count = [0, 0, 0, 0];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (!inside(x, y)) continue;
    const site = ((y & 1) << 1) | (x & 1);
    sum[site] += pixels[y * width + x] - base[site];
    count[site]++;
  }
  const mean = sum.map((s, i) => count[i] ? s / count[i] : 0);
  const average = mean.reduce((a, b) => a + b, 0) / 4;
  if (!(average > 0) || mean.some(m => m <= SITE_GAIN_RANGE[0] * average || m >= SITE_GAIN_RANGE[1] * average)) return [1, 1, 1, 1];
  return mean.map(m => m / average);
}
/** Site gains outside this range of their mean are no colour filter but stray light or noise. */
const SITE_GAIN_RANGE = [0.25, 4] as const;

/** Each 2 × 2 site's background: the frame's `background` moved by that
 *  site's median over the mean of the four (colour filter offsets). */
export function siteBackgrounds({ pixels, width, height, max }: DynamicsRaster, background: number) {
  const medians = [0, 1, 2, 3].map(site => {
    const counts = new Uint32Array(max + 1);
    let n = 0;
    for (let y = site >> 1; y < height; y += 6) for (let x = site & 1; x < width; x += 2) { counts[Math.min(max, pixels[y * width + x])]++; n++; }
    let seen = 0;
    for (let v = 0; v < counts.length; v++) if ((seen += counts[v]) > n / 2) return v;
    return 0;
  });
  const mean = medians.reduce((a, b) => a + b, 0) / 4;
  return medians.map(m => background + m - mean);
}

/** Misfit share above which a swing's light is not on the locked pulse grid. */
export const SWING_GRID_RESIDUAL = 0.2;

/** A swing locked at `pulses` LED pulses per sweep period lays every pulse
 *  on one of `pulses` fixed phases, at c + A sin(φ + 2πk / pulses) along
 *  the sweep. A, c, φ and the dot width are fitted to the swing's profile
 *  by least squares on equal Gaussian dots, their height solved exactly;
 *  only the dots' places decide A, so neither the halo, the background nor
 *  the sensor's response bias it. `residual` is the misfit's share of the
 *  profile: large when the pulses are off that grid. */
export function swingPulseFit(profile: Float64Array, pulses: number, guess: { center: number; amplitude: number; sigma: number }) {
  const r = (profile.length - 1) / 2, n = profile.length;
  const s = new Float64Array(n);
  for (let i = 0; i < n; i++) s[i] = ((profile[i - 1] ?? profile[i]) + profile[i] + (profile[i + 1] ?? profile[i])) / 3;
  let ss = 0;
  for (const v of s) ss += v * v;
  const model = new Float64Array(n);
  const misfit = (c: number, a: number, phi: number, sigma: number) => {
    model.fill(0);
    const reach = 4 * sigma;
    for (let k = 0; k < pulses; k++) {
      const q = c + a * Math.sin(phi + 2 * Math.PI * k / pulses) + r;
      for (let i = Math.max(0, Math.floor(q - reach)); i <= Math.min(n - 1, Math.ceil(q + reach)); i++)
        model[i] += Math.exp(-0.5 * ((i - q) / sigma) ** 2);
    }
    let mm = 0, ms = 0;
    for (let i = 0; i < n; i++) { mm += model[i] * model[i]; ms += model[i] * s[i]; }
    return mm > 0 ? ss - ms * ms / mm : ss;
  };
  let best = { error: Infinity, c: guess.center, a: guess.amplitude, phi: 0, sigma: guess.sigma };
  for (let p = 0; p < 24; p++) for (let j = -10; j <= 10; j++) {
    const phi = p * 2 * Math.PI / pulses / 24, a = guess.amplitude * (1 + 0.005 * j);
    const error = misfit(guess.center, a, phi, guess.sigma);
    if (error < best.error) best = { error, c: guess.center, a, phi, sigma: guess.sigma };
  }
  const step = { c: 1, a: 1, phi: 0.02, sigma: 0.5 };
  for (let round = 0; round < 80 && step.a > 1e-3; round++) {
    let improved = false;
    for (const key of ["c", "a", "phi", "sigma"] as const) for (const sign of [1, -1]) {
      const trial = { ...best, [key]: best[key] + sign * step[key] };
      if (trial.sigma <= 0.5) continue;
      const error = misfit(trial.c, trial.a, trial.phi, trial.sigma);
      if (error < best.error) { best = { ...trial, error }; improved = true; }
    }
    if (!improved) for (const key of ["c", "a", "phi", "sigma"] as const) step[key] /= 2;
  }
  return { amplitudePx: Math.abs(best.a), sigmaPx: best.sigma, residual: ss > 0 ? Math.sqrt(best.error / ss) : 1 };
}

/** Image amplitude of a sinusoid through dots one `periodUs` apart, at
 *  `hz`, by least squares over its phase: a check on the swing when the
 *  pulse clock is known. */
export function dotsAmplitude(along: number[], periodUs: number, hz: number) {
  if (along.length < 4) return null;
  const w = 2 * Math.PI * hz / 1e6, mid = (along.length - 1) / 2;
  let best: { error: number; amplitude: number } | null = null;
  for (let i = -400; i <= 400; i++) {
    const t0 = i * periodUs / 400;
    const u = along.map((_, k) => Math.sin(w * (t0 + (k - mid) * periodUs)));
    const n = u.length, su = u.reduce((a, b) => a + b, 0), sp = along.reduce((a, b) => a + b, 0);
    const suu = u.reduce((a, b) => a + b * b, 0), sup = u.reduce((a, b, k) => a + b * along[k], 0);
    const det = n * suu - su * su;
    if (Math.abs(det) < 1e-12) continue;
    const amplitude = (n * sup - su * sp) / det, offset = (sp - amplitude * su) / n;
    const error = u.reduce((a, b, k) => a + (along[k] - offset - amplitude * b) ** 2, 0);
    if (!best || error < best.error) best = { error, amplitude };
  }
  return best && Math.abs(best.amplitude);
}

/** Time at which a monotone path passes `u`, or null outside it. */
function timeAt(path: PathSample[], u: number) {
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1].x, b = path[i].x;
    if ((u - a) * (u - b) <= 0 && a !== b) return path[i - 1].tUs + (path[i].tUs - path[i - 1].tUs) * (u - a) / (b - a);
  }
  return null;
}

const along = (s: Spot, e: Pt) => (s.sxx ?? 0) * e.x * e.x + 2 * (s.sxy ?? 0) * e.x * e.y + (s.syy ?? 0) * e.y * e.y;

export type PatternInput = {
  hz: number; dutyPct: number;
  /** Mirror amplitude over the commanded amplitude at the sweep rate, as
   *  modelled; the smear's mirror path already carries it. */
  sweepGain: number;
  /** The pulse clock fitted from held flashes, when it locked. */
  clockHz?: number | null;
  /** Static ends: their spots and held volts along x. */
  low: { spot: Spot; volts: number }; high: { spot: Spot; volts: number };
  smear: { spots: Spot[]; riseUs: number; fallUs: number; mirror: PathSample[];
    /** When the sweep rose through its centre; the window's middle when absent. */
    crossingUs?: number };
  size: { width: number; height: number };
  /** The image swing from a whole-period exposure of the sweep: its centre,
   *  amplitude along the probe direction and rate. Dots are then timed on it,
   *  not on the modelled mirror path. */
  swing?: { center: Pt; amplitudePx: number; hz: number; commandedV: number } | null;
};
/** How the swing reading stands, for the record: shutter periods, the
 *  share of a steady swing's variance its reported path holds over them,
 *  and the dots' own amplitude over the swing's at the locked clock. */
export type SwingCheck = {
  /** Why no swing was read; the pitch is then not measured. */
  reason?: string | null;
  /** The swing's brightest pixel, % of full scale. */
  peakPct?: number | null; amplitudePx: number | null; periods: number; pathShare: number | null; dotsRatio: number | null;
  /** How the amplitude was read: from the pulses' places on the locked grid, or from the light's spread. */
  method?: "pulses" | "spread";
  /** The pulse fit's misfit share of the swing's profile. */
  gridResidual?: number | null };

/** Dots of a smear against the comb the configured PWM predicts along the
 *  intended mirror path; the static ends give the image scale. */
export function judgePattern({ hz, dutyPct, sweepGain, clockHz = null, low, high, smear, size, swing = null }: PatternInput): PatternView {
  const span = sub(high.spot, low.spot);
  const lengthPx = norm(span);
  const box = (points: Pt[]): Box => {
    const pad = 16;
    const x0 = Math.max(0, Math.floor(Math.min(...points.map(p => p.x)) - pad));
    const y0 = Math.max(0, Math.floor(Math.min(...points.map(p => p.y)) - pad));
    const x1 = Math.min(size.width, Math.ceil(Math.max(...points.map(p => p.x)) + pad));
    const y1 = Math.min(size.height, Math.ceil(Math.max(...points.map(p => p.y)) + pad));
    return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
  };
  const empty = (verdict: PatternVerdict): PatternView => {
    const b = box([low.spot, high.spot, ...smear.spots]);
    const local = (p: Pt) => ({ x: p.x - b.x, y: p.y - b.y });
    return { box: b, ticks: [], dots: smear.spots.map(s => ({ ...local(s), lengthPx: 0, matched: false, rejection: s.rejection })),
      ends: [local(low.spot), local(high.spot)], measuredHz: null, smearHz: null, sweepGain: null, dutyPct: null, dutyAtMost: false,
      matched: 0, expected: 0, verdict,
      sweep: null, unresolved: null, room: null, pxPerV: null };
  };
  const travelV = high.volts - low.volts;
  if (!(lengthPx > 4 && travelV > 0) || smear.mirror.length < 2) return empty("missing");
  const e = { x: span.x / lengthPx, y: span.y / lengthPx };
  const across = { x: -e.y, y: e.x };
  const staticWidth = Math.sqrt((along(low.spot, across) + along(high.spot, across)) / 2);
  const offLinePx = Math.max(OFF_LINE_MIN_PX, OFF_LINE_WIDTHS * staticWidth);
  const spots = smear.spots.filter(spot => Math.abs(dot(sub(spot, low.spot), across)) <= offLinePx);
  const pxPerV = lengthPx / travelV;
  const position = (u: number): Pt => ({ x: low.spot.x + e.x * pxPerV * (u - low.volts), y: low.spot.y + e.y * pxPerV * (u - low.volts) });
  const periodUs = 1e6 / hz;
  const rateAt = (t: number) => {
    const a = interpolate(smear.mirror, t - 100, "x"), b = interpolate(smear.mirror, t + 100, "x");
    return a === null || b === null ? null : Math.abs(b - a) / 200;
  };
  const meanRate = Math.abs(smear.mirror.at(-1)!.x - smear.mirror[0].x) / (smear.mirror.at(-1)!.tUs - smear.mirror[0].tUs);
  const windowUs = smear.fallUs - smear.riseUs;
  const pitchPx = swing && windowUs > 0
    ? 2 * swing.amplitudePx * Math.sin(Math.PI * swing.hz * windowUs / 1e6) / windowUs * periodUs
    : pxPerV * meanRate * periodUs;
  const staticBlur = (along(low.spot, e) + along(high.spot, e)) / 2;
  const middleUs = smear.crossingUs ?? (smear.riseUs + smear.fallUs) / 2;
  // On the measured swing a dot's phase follows from its place alone; the
  // time origin is arbitrary, the period exact.
  const onSwing = (spot: Pt) => {
    const s = dot(sub(spot, swing!.center), e) / swing!.amplitudePx;
    if (Math.abs(s) >= 1) return null;
    const w = 2 * Math.PI * swing!.hz / 1e6;
    return { t: middleUs + Math.asin(s) / w, rate: swing!.amplitudePx * w * Math.sqrt(1 - s * s) / pxPerV };
  };
  const dots = spots.map(spot => {
    const timed = swing ? onSwing(spot) : null;
    const u = low.volts + dot(sub(spot, low.spot), e) / pxPerV;
    const t = swing ? timed?.t ?? null : timeAt(smear.mirror, u);
    const rate = swing ? timed?.rate ?? null : t === null ? null : rateAt(t);
    const lengthPx = Math.sqrt(Math.max(0, 12 * (along(spot, e) - staticBlur)));
    return { spot, t, lengthPx, duty: rate ? lengthPx / (pxPerV * rate * periodUs) : null };
  }).sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity));
  const window = smear.mirror.filter(m => m.tUs >= smear.riseUs && m.tUs <= smear.fallUs).map(m => m.x);
  const travelPx = window.length > 1 ? pxPerV * (Math.max(...window) - Math.min(...window)) : 0;
  const reach = spots.flatMap(spot => {
    const c = dot(sub(spot, low.spot), e), half = Math.sqrt(Math.max(0, 3 * (along(spot, e) - staticBlur)));
    return [c - half, c + half];
  });
  const spanPx = reach.length ? Math.max(...reach) - Math.min(...reach) : 0;
  const verdictOf = (): PatternVerdict | null => {
    if (travelPx > 4 * Math.sqrt(Math.max(staticBlur, 1)) && spanPx < STILL_FRACTION * travelPx) return "still";
    if (spots.some(s => s.rejection === "edge")) return "clipped";
    if (spots.some(s => s.rejection === "saturated")) return "saturated";
    if (dots.some(d => d.lengthPx > CONTINUOUS_PITCHES * pitchPx) && dots.length < 3) return "continuous";
    return null;
  };
  const early = verdictOf();
  // A pulse the shutter may cut leaves a shortened dot off its true centre;
  // dots and ticks both count only pulses clear of the window edges.
  const guardUs = periodUs * edgeGuardPeriods(dutyPct);
  const opens = smear.riseUs + guardUs, closes = smear.fallUs - guardUs;
  const timed = dots.filter(d => d.t !== null && d.t >= opens && d.t <= closes) as (typeof dots[number] & { t: number })[];
  if (early || timed.length < 2) {
    const view = empty(early ?? "missing");
    return { ...view, dots: dots.map(d => ({ x: d.spot.x - view.box.x, y: d.spot.y - view.box.y, lengthPx: d.lengthPx,
      matched: false, rejection: d.spot.rejection })) };
  }
  const gaps = timed.slice(1).map((d, i) => d.t - timed[i].t);
  // Consecutive dots one pitch apart; a missing pulse leaves a double gap.
  const unit = median(gaps);
  const index = timed.map(d => Math.round((d.t - timed[0].t) / unit));
  const n = timed.length, si = index.reduce((s, k) => s + k, 0), st = timed.reduce((s, d) => s + d.t, 0);
  const sii = index.reduce((s, k) => s + k * k, 0), sit = timed.reduce((s, d, i) => s + index[i] * d.t, 0);
  const measuredPeriod = n > 1 && n * sii - si * si > 0 ? (n * sit - si * st) / (n * sii - si * si) : unit;
  // The pitch is measured only on the measured swing: through the modelled
  // path it would carry the model's gain error. The frequency is the pulse
  // clock's alone.
  const smearHz = swing ? 1e6 / measuredPeriod : null;
  const modelHz = 1e6 / measuredPeriod;
  const measuredHz = clockHz;
  const sweepGainMeasured = swing ? swing.amplitudePx / (pxPerV * swing.commandedV)
    : clockHz === null ? null : sweepGain * clockHz / modelHz;
  // The comb keeps the configured period; only its phase is fitted.
  const k = timed.map(d => Math.round((d.t - timed[0].t) / periodUs));
  const phase = timed.reduce((s, d, i) => s + d.t - k[i] * periodUs, 0) / timed.length;
  const first = Math.ceil((opens - phase) / periodUs), last = Math.floor((closes - phase) / periodUs);
  const tickTimes: number[] = [];
  for (let j = first; j <= last; j++) tickTimes.push(phase + j * periodUs);
  const near = (d: { t: number }, t: number) => Math.abs(d.t - t) <= TICK_MATCH * periodUs;
  // A tick inside the guards may be met by a dot just past them: a timing
  // error near the shutter edge must not read as a missing pulse.
  const anyTimed = dots.filter(d => d.t !== null) as (typeof dots[number] & { t: number })[];
  const hit = (t: number) => anyTimed.some(d => near(d, t));
  const tickPoints = tickTimes.flatMap(t => {
    if (swing) {
      const at = swing.amplitudePx * Math.sin(2 * Math.PI * swing.hz * (t - middleUs) / 1e6);
      return [{ x: swing.center.x + e.x * at, y: swing.center.y + e.y * at, hit: hit(t) }];
    }
    const u = interpolate(smear.mirror, t, "x");
    return u === null ? [] : [{ ...position(u), hit: hit(t) }];
  });
  const matched = timed.filter(d => tickTimes.some(t => near(d, t)));
  const ticksHit = tickTimes.filter(hit).length;
  const duty = measuredDuty(timed.map(d => along(d.spot, e)), [along(low.spot, e), along(high.spot, e)], pitchPx);
  const verdict: PatternVerdict = tickTimes.length < PATTERN_MIN_DOTS ? "unresolvable"
    : [smearHz, measuredHz].some(f => f !== null && Math.abs(f / hz - 1) > PATTERN_HZ_TOLERANCE) ? "off-comb"
    : !duty.atMost && duty.pct > dutyPct + PATTERN_DUTY_TOLERANCE_PP ? "long-dots"
    : ticksHit < tickTimes.length ? "missing" : smearHz === null ? "no-pitch" : "ok";
  const b = box([low.spot, high.spot, ...tickPoints, ...timed.map(d => d.spot)]);
  const local = (p: Pt) => ({ x: p.x - b.x, y: p.y - b.y });
  return {
    box: b, ticks: tickPoints.map(p => ({ ...local(p), hit: p.hit })),
    dots: timed.map(d => ({ ...local(d.spot), lengthPx: d.lengthPx, matched: matched.includes(d) })),
    ends: [local(low.spot), local(high.spot)], measuredHz, smearHz, sweepGain: { model: sweepGain, measured: sweepGainMeasured },
    dutyPct: Number.isFinite(duty.pct) ? duty.pct : null, dutyAtMost: duty.atMost,
    matched: ticksHit, expected: tickTimes.length, verdict, sweep: null, unresolved: null, room: null, pxPerV: null,
    swingCheck: swing ? { amplitudePx: swing.amplitudePx, periods: 0, pathShare: null,
      dotsRatio: clockHz === null ? null : (dotsAmplitude(timed.map(d => dot(sub(d.spot, swing.center), e)), 1e6 / clockHz, swing.hz) ?? NaN)
        / swing.amplitudePx || null } : null,
  };
}

/** Duty from the dots' spread along the sweep above the static dot's: a
 *  dot of length L adds L²/12. The noise of that excess is the scatter of
 *  the dots' and the static ends' spreads; an excess within three of its
 *  noise is no length at all, and the duty is then only bounded. */
export function measuredDuty(dotVar: number[], staticVar: number[], pitchPx: number) {
  const still = staticVar.reduce((a, b) => a + b, 0) / staticVar.length;
  const excess = dotVar.map(v => v - still);
  const mid = median(excess);
  const scatter = 1.4826 * median(excess.map(v => Math.abs(v - mid)));
  const ends = staticVar.length > 1 ? Math.abs(staticVar[0] - staticVar[1]) / 2 : 0;
  const noise = Math.max(scatter / Math.sqrt(Math.max(1, excess.length)), ends, 0.01 * still);
  const pct = (variance: number) => 100 * Math.sqrt(12 * Math.max(0, variance)) / pitchPx;
  return mid > 3 * noise ? { pct: pct(mid), atMost: false } : { pct: pct(Math.max(0, mid) + 3 * noise), atMost: true };
}

// ---- Axes ---------------------------------------------------------------

/** Static step along each drive axis, as a fraction of the drive amplitude. */
export const AXES_STEP_FRACTION = 0.5;
export const AXES_EXPOSURES = 3;
/** Shortest step that still resolves a direction, px. */
const AXES_MIN_STEP_PX = 3;
/** Largest angle between a step and its expected image direction. */
export const AXES_DIRECTION_DEG = 30;
/** The drive axes are orthogonal within this many degrees. */
export const AXES_SKEW_DEG = 30;
/** Margin the full drive amplitude keeps from the frame edge, fraction of the shorter side. */
export const AXES_MARGIN = 0.03;

export type AxesRole = "rest" | "x" | "y";
export type AxesVerdict = "ok" | "missing" | "direction" | "skew" | "outside";
export type AxesView = {
  width: number; height: number; scale: number;
  rest: Pt | null; x: Pt | null; y: Pt | null;
  /** Image pixels per drive volt along each axis. */
  pxPerV: { x: Pt | null; y: Pt | null };
  /** Expected image direction of each step, unit vectors. */
  expected: { x: Pt; y: Pt } | null;
  angleDeg: number | null;
  /** Corners of the full drive amplitude about rest. */
  box: Pt[] | null;
  verdict: AxesVerdict;
  /** The window the picture shows, centred on rest. */
  zoom: Zoom | null;
  /** Largest drive amplitude whose box fits, volts; null when it fits. */
  fitsAmplitudeV: number | null;
};
export type AxesPicture = { eyes: Partial<Record<LiveEye, AxesView>>; stepV: number };

export function axesVisits(settings: LiveSettings, center: Record<LiveEye, Pt>, settleUs: Record<LiveEye, number>) {
  const visits: Visit[] = [];
  const roles = new Map<number, { eye: LiveEye; role: AxesRole }>();
  const step = AXES_STEP_FRACTION * settings.amplitudeV;
  let id = 0;
  for (const eye of measurementEyes(settings.eye)) {
    for (const [role, dx, dy] of [["rest", 0, 0], ["x", step, 0], ["y", 0, step]] as const) {
      visits.push({ id, eye, cameras: [eye], settleUs: settleUs[eye], dwellUs: heldExposureUs(settings.hz),
        target: { volts: { x: center[eye].x + dx, y: center[eye].y + dy } } });
      roles.set(id++, { eye, role });
    }
  }
  return { visits, roles, stepV: step };
}

export function judgeAxes(input: {
  rest: Pt | null; x: Pt | null; y: Pt | null; stepV: number; amplitudeV: number;
  expected: { x: Pt; y: Pt } | null; size: { width: number; height: number; scale: number };
}): AxesView {
  const { rest, x, y, stepV, amplitudeV, expected, size } = input;
  const base = { ...size, rest, x, y, expected, pxPerV: { x: null, y: null }, angleDeg: null, box: null, fitsAmplitudeV: null,
    zoom: null };
  if (!rest || !x || !y) return { ...base, verdict: "missing" };
  const vx = sub(x, rest), vy = sub(y, rest);
  if (norm(vx) < AXES_MIN_STEP_PX || norm(vy) < AXES_MIN_STEP_PX) return { ...base, verdict: "missing" };
  const pxPerV = { x: { x: vx.x / stepV, y: vx.y / stepV }, y: { x: vy.x / stepV, y: vy.y / stepV } };
  const angleDeg = Math.acos(Math.max(-1, Math.min(1, dot(vx, vy) / (norm(vx) * norm(vy))))) * 180 / Math.PI;
  const box = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => ({
    x: rest.x + amplitudeV * (a * pxPerV.x.x + b * pxPerV.y.x), y: rest.y + amplitudeV * (a * pxPerV.x.y + b * pxPerV.y.y) }));
  const margin = AXES_MARGIN * Math.min(size.width, size.height);
  // Scale of the box about rest that touches the margin.
  const fit = Math.min(...box.map(c => {
    const d = sub(c, rest);
    const limit = (v: number, r: number, hi: number) => v > 0 ? (hi - margin - r) / v : v < 0 ? (margin - r) / v : Infinity;
    return Math.min(limit(d.x, rest.x, size.width), limit(d.y, rest.y, size.height));
  }));
  const within = (v: Pt, e: Pt) => dot(v, e) / norm(v) >= Math.cos(AXES_DIRECTION_DEG * Math.PI / 180);
  const verdict: AxesVerdict = expected && (!within(vx, expected.x) || !within(vy, expected.y)) ? "direction"
    : Math.abs(angleDeg - 90) > AXES_SKEW_DEG ? "skew" : fit < 1 ? "outside" : "ok";
  return { ...base, pxPerV, angleDeg, box, verdict,
    fitsAmplitudeV: fit < 1 ? Math.max(0, Math.floor(20 * fit * amplitudeV) / 20) : null };
}

// ---- Scan ---------------------------------------------------------------

export type CellState = "pending" | "running" | "good" | "rejected";
export type CellReason = "clipped" | "saturated" | "few-flashes" | "few-rings";
export type ScanCell = {
  eye: LiveEye; axis: Axis; frequencyHz: number; block: number;
  state: CellState; reason: CellReason | null; flashes: number; rings: number;
  /** Rings too short against the still dot to read: the cell counts by its flashes alone. */
  ringUnresolved?: boolean;
};

/** Why a block that ran out of time is short: the most common frame
 *  rejection, else too few lit exposures. */
export function cellReason(counts: { flashes: number; rings: number; edge: number; saturated: number },
                           goals: { flashes: number; rings: number }): CellReason {
  if (counts.flashes >= goals.flashes) return "few-rings";
  if (counts.edge || counts.saturated) return counts.edge >= counts.saturated ? "clipped" : "saturated";
  return "few-flashes";
}

// ---- Verify -------------------------------------------------------------

/** Ring radius spread across the verification rates, percent of the mean.
 *  The ring metric repeats to about 1 %; the uncompensated baseline filter
 *  alone shrinks an 80 Hz ring by about a third. */
export const VERIFY_SPREAD_PCT = 5;
/** Spread with the new records wider than with the stored ones by more than
 *  this, percentage points: Save warns. */
export const VERIFY_WORSE_PP = 0.5;
/** Standard errors the new spread must exceed the stored one by to read as worse. */
export const VERIFY_WORSE_SIGMA = 2;
/** Resamples of a paired bootstrap. */
const PAIRED_RESAMPLES = 400;
/** Times a rate's first pass flies again to match its second pass's level. */
export const VERIFY_RELEVEL_TRIES = 2;
/** The scatter of a paired difference between flights of the same two
 *  record sets, percentage points, until this run's own Retries measure it:
 *  run 18's L repeats at one level (+0.43, +0.06, +0.77 pp). */
export const VERIFY_FLIGHT_SD_PP = 0.4;
/** A paired difference: new spread minus stored, its σ, and how many flights it holds. */
export type Paired = { diffPct: number; sdPct: number; flights?: number };
/** The new records' spread minus the stored ones', from passes flown rate by
 *  rate in turn, with its standard error within the flight: a bootstrap
 *  resamples the exposures of both passes with shared draws, so what moved
 *  both at that time cancels in the difference. Over the rates both passes
 *  measured; null with fewer than two. */
export function pairedSpread(after: readonly VerifyRing[], before: readonly VerifyRing[]): Paired | null {
  const pairs = after.flatMap(a => { const b = before.find(r => r.hz === a.hz); return b ? [[a, b] as const] : []; });
  if (pairs.length < 2) return null;
  const radii = (r: VerifyRing) => r.radiiPx?.length ? r.radiiPx : [r.radiusPx];
  const diff = (pick: (radii: readonly number[]) => number) =>
    spreadPct(pairs.map(([a]) => ({ radiusPx: pick(radii(a)) })))! - spreadPct(pairs.map(([, b]) => ({ radiusPx: pick(radii(b)) })))!;
  const diffPct = diff(medianOf);
  const n = Math.max(...pairs.flatMap(p => p.map(r => radii(r).length)));
  let seed = 0x9e3779b9;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const draws: number[] = [];
  for (let b = 0; b < PAIRED_RESAMPLES; b++) {
    const u = Array.from({ length: n }, next);
    draws.push(diff(values => medianOf(values.map((_, k) => values[Math.floor(u[k] * values.length)]))));
  }
  const mean = draws.reduce((a, v) => a + v, 0) / draws.length;
  return { diffPct, sdPct: Math.sqrt(draws.reduce((a, v) => a + (v - mean) ** 2, 0) / (draws.length - 1)), flights: 1 };
}
/** Flights of the same two record sets as one difference: their mean, its σ
 *  from each flight's own σ and the between-flight scatter (this run's, once
 *  three flights measure it, never below VERIFY_FLIGHT_SD_PP). */
export function combineFlights(flights: readonly Paired[]): Paired {
  const n = flights.length, mean = flights.reduce((a, f) => a + f.diffPct, 0) / n;
  const sample = n >= 3 ? Math.sqrt(flights.reduce((a, f) => a + (f.diffPct - mean) ** 2, 0) / (n - 1)) : 0;
  const between = Math.max(VERIFY_FLIGHT_SD_PP, sample);
  return { diffPct: mean, sdPct: Math.sqrt(flights.reduce((a, f) => a + f.sdPct ** 2 + between ** 2, 0)) / n, flights: n };
}
/** Whether the new records' spread is worse than the stored ones' beyond the
 *  scatter of their paired difference (both spreads' own scatter without a pairing). */
export function spreadWorse(v: Pick<VerifyView, "spreadPct" | "beforeSpreadPct" | "spreadSdPct" | "beforeSpreadSdPct" | "paired">) {
  if (v.paired) return v.paired.diffPct > Math.max(VERIFY_WORSE_PP, VERIFY_WORSE_SIGMA * v.paired.sdPct);
  if (v.spreadPct === null || v.beforeSpreadPct === null) return false;
  const sd = Math.hypot(v.spreadSdPct ?? 0, v.beforeSpreadSdPct ?? 0);
  return v.spreadPct - v.beforeSpreadPct > Math.max(VERIFY_WORSE_PP, VERIFY_WORSE_SIGMA * sd);
}
/** A paired difference as read: signed, ± σ, and the flights it averages. */
export const pairedText = (p: Paired) => `${p.diffPct >= 0 ? "+" : "−"}${Math.abs(p.diffPct).toFixed(1)} ± ${p.sdPct.toFixed(1)} pp` +
  ((p.flights ?? 1) > 1 ? ` · ${p.flights} flights` : "");
/** Eyes whose rings spread wider with the new records than with the stored ones. */
export const verifyRegressions = (picture: VerifyPicture | null) => Object.entries(picture?.eyes ?? {}).flatMap(([eye, v]) =>
  picture?.before === "stored" && v && spreadWorse(v)
    ? [`${eye} ${v.spreadPct!.toFixed(1)}% against ${v.beforeSpreadPct!.toFixed(1)}% stored` + (v.paired
      ? ` · paired ${pairedText(v.paired)}`
      : ` · ± ${(v.spreadSdPct ?? 0).toFixed(1)} and ${(v.beforeSpreadSdPct ?? 0).toFixed(1)}`)] : []);
/** Ring exposures per eye and rate: their median radius is the ring's, their scatter its error. */
export const VERIFY_RINGS = 6;
/** Low, middle and high rates; the high rate falls back while the planner
 *  refuses it. */
export const VERIFY_HZ = { low: [10, 20, 30], middle: [40], high: [80, 60, 45] } as const;

export type Ellipse = { x: number; y: number; a: number; b: number; angleRad: number; radiusPx: number };
/** `sdPx`: the standard error of the radius over the ring's exposures;
 *  `radiiPx`: each exposure's radius, in the order flown. */
export type VerifyRing = Ellipse & { hz: number; sdPx?: number; radiiPx?: number[] };
export type VerifyVerdict = "ok" | "spread" | "missing" | "refused";
export type VerifyView = {
  width: number; height: number; scale: number;
  after: VerifyRing[]; before: VerifyRing[];
  spreadPct: number | null; beforeSpreadPct: number | null;
  /** Each spread's standard error from its rings' scatter, percentage points. */
  spreadSdPct?: number | null; beforeSpreadSdPct?: number | null;
  /** The spread's change from the stored records, paired rate by rate. */
  paired?: Paired | null;
  verdict: VerifyVerdict;
  /** The window the picture shows, centred on the rings. */
  zoom: Zoom | null;
};
export type VerifyPicture = { eyes: Partial<Record<LiveEye, VerifyView>>; frequencies: number[]; before: "stored" | "uncompensated" };

/** The traced ellipse of a ring exposure from its lit-pixel moments: a
 *  uniformly traced ellipse has variance a²/2 along its major axis. */
export function ellipseOf(s: { x: number; y: number; sxx: number; syy: number; sxy: number }): Ellipse {
  const mean = (s.sxx + s.syy) / 2, diff = Math.sqrt(((s.sxx - s.syy) / 2) ** 2 + s.sxy ** 2);
  return { x: s.x, y: s.y, a: Math.sqrt(2 * (mean + diff)), b: Math.sqrt(2 * Math.max(0, mean - diff)),
    angleRad: 0.5 * Math.atan2(2 * s.sxy, s.sxx - s.syy), radiusPx: Math.sqrt(s.sxx + s.syy) };
}

export const spreadPct = (rings: { radiusPx: number }[]) => {
  if (rings.length < 2) return null;
  const r = rings.map(ring => ring.radiusPx);
  return 100 * (Math.max(...r) - Math.min(...r)) / (r.reduce((a, b) => a + b, 0) / r.length);
};

/** The spread's standard error: the largest and smallest rings' errors added, over the mean radius. */
export const spreadSdPct = (rings: { radiusPx: number; sdPx?: number }[]) => {
  if (rings.length < 2) return null;
  const order = [...rings].sort((a, b) => a.radiusPx - b.radiusPx), mean = rings.reduce((a, r) => a + r.radiusPx, 0) / rings.length;
  return 100 * Math.hypot(order[0].sdPx ?? 0, order[order.length - 1].sdPx ?? 0) / mean;
};

export const medianOf = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  return n % 2 ? sorted[n >> 1] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
};

/** One rate's ring from its exposures' ellipses: the one of median radius,
 *  the radius their median, its error their robust scatter over √n. */
export function verifyRing(ellipses: readonly Ellipse[], hz: number): VerifyRing {
  const radii = ellipses.map(e => e.radiusPx), radius = medianOf(radii);
  const middle = [...ellipses].sort((a, b) => Math.abs(a.radiusPx - radius) - Math.abs(b.radiusPx - radius))[0];
  const scale = radius > 0 && middle.radiusPx > 0 ? radius / middle.radiusPx : 1;
  const sdPx = ellipses.length > 1 ? 1.4826 * medianOf(radii.map(r => Math.abs(r - radius))) / Math.sqrt(ellipses.length) : 0;
  return { ...middle, a: middle.a * scale, b: middle.b * scale, radiusPx: radius, hz, sdPx, radiiPx: radii };
}

export function judgeVerify(after: VerifyRing[], frequencies: number[], refused: boolean): VerifyVerdict {
  if (refused) return "refused";
  if (after.length < frequencies.length) return "missing";
  return spreadPct(after)! <= VERIFY_SPREAD_PCT ? "ok" : "spread";
}

export function verifyVisits(settings: LiveSettings, hz: number, center: Record<LiveEye, Pt>,
                             timing: Record<LiveEye, RingTiming>, originNs: bigint) {
  const visits: Visit[] = [];
  const roles = new Map<number, { eye: LiveEye; arc?: Arc }>();
  const periodUs = Math.round(1e6 / hz);
  let id = 0;
  for (const eye of measurementEyes(settings.eye)) {
    const base = { settleUs: timing[eye].readoutUs, target: { volts: center[eye] },
      shape: { kind: "ring" as const, periodUs, ampRad: settings.amplitudeV, ratio: 1, axisRad: 0 } };
    for (const { visit, arc } of ringVisits(eye, base, periodUs, timing[eye], originNs, () => id++)) {
      visits.push(visit);
      roles.set(visit.id!, arc ? { eye, arc } : { eye });
    }
  }
  return { visits, roles };
}

/** The lowest rate whose whole period fits the camera's longest pulse. */
export function verifyLowHz(maxPulseUs: number) {
  return VERIFY_HZ.low.find(hz => 1e6 / hz <= maxPulseUs) ?? null;
}
