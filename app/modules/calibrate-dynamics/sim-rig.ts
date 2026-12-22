// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import type { MirrorRecord, Visit } from "core/Motion";
import type { RigIdentity } from "./contract";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, filterStep, NOMINAL_MIRROR, response, type Complex, type PlantAxis } from "./plant";
import type { PathSample, Pt, StepId } from "./procedure";
import { checkEnvelope, checkPoseWithin } from "./aim";
import { assertCommandWithin, assertPoseWithin, assertWithinEnvelope, mirrorCut, type EyeTiming, type ExposureSide, type Rig } from "./rig";
import { aimLimitOf, LIVE_EYES, MAX_GAIN_DB, type LiveEye, type LiveSettings, type Segment, type VoltagePair } from "./study";
import type { DynamicsRaster } from "./types";
import type { ControllerDisarm } from "@lib/orchestrator/contracts";
import { usToNs } from "@lib/util/time";

/** A step the simulated rig fails, each the way a real rig most often does:
 *  a reflection puts a second flashing spot in each fovea, the LED flashes
 *  15 % slow, the drive gain carries the amplitude out of frame, the first
 *  block saturates once, no gain source exists for the record, and the
 *  planner ignores the record. */
export type SimFault = StepId;
export type SimOptions = {
  fault?: SimFault; width?: number; height?: number; paceMs?: number;
  /** The LED dark: frames hold only noise and hot pixels. */
  ledOff?: boolean;
  /** Drive volts that centre the LED in each fovea. */
  led?: Partial<Record<LiveEye, Pt>>;
  /** Single saturated pixels per frame. */
  hotPixels?: number;
  /** Flashing sources the wide camera sees; default one, none when the LED is dark. */
  wideLeds?: number;
  /** Every n-th fovea preview misses the LED pulse. */
  flicker?: number;
  /** The real mirror's swing over the nominal plant's at every rate (1: as modelled). */
  swingGain?: Partial<Record<LiveEye, number>>;
  /** LED pulse brightness over the default. */
  brightness?: number;
  /** The dot's spread on +x over that on −x (1: symmetric). */
  psfSkew?: Partial<Record<LiveEye, number>>;
  /** Still-dot frames of scan blocks from this index on are overwritten before they are read. */
  restLossFromBlock?: number;
  /** The planner's acceleration cap, V/ms²: a ring past it refuses the list. */
  accelCapVPerMs2?: number;
  /** A dim blob far from the LED in every fovea frame the LED leaves dark, as on the rig. */
  darkStray?: boolean;
  /** Pattern's swing frames are overwritten before they are read: the dot pitch goes unmeasured. */
  swingLoss?: boolean;
  /** µs a shutter longer than 25 ms closes before its dwell ends. */
  longShutterTrimUs?: number;
  /** Records the controller holds when the run starts. */
  stored?: Partial<Record<LiveEye, MirrorRecord>>;
  /** The dot as a sum of round Gaussians (σ px, share of the light), with a
   *  lens halo; default a single tight Gaussian. */
  psf?: { sigmaPx: number; share: number }[];
  /** Pixel response above this share of full scale grows at `slope` of its
   *  input: a sensor that compresses near full well. */
  knee?: { at: number; slope: number };
  /** This axis swings with a ripple across the ladder's band (±35 % from tone to tone): no resonance fits it. */
  ladderMisfit?: { eye: LiveEye; axis: "x" | "y" };
};

const MAX = 4095;
const D_PER_VOLT = 1000;
const LAG_US = 5350;
const BACKGROUND = 60;
/** LED counts of one whole pulse at REFERENCE_DB; two pulses in one held exposure stay unclipped. */
const BRIGHT = 1800;
const REFERENCE_DB = 14;
/** Read noise at REFERENCE_DB, counts. */
const NOISE = 3;
const READOUT_US = 4000;
/** The planner's acceleration cap on a commanded sinusoid, V/ms². */
const SIM_ACCEL_V_PER_MS2 = 7;
/** Exposures one call flies before it reports running out of time. */
const EXPOSURE_CAP = 600;
const PLANT: Record<LiveEye, Record<"x" | "y", PlantAxis>> = {
  L: { x: { resonanceHz: 320, q: 29, delayUs: 60, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING },
    y: { resonanceHz: 318, q: 28, delayUs: 70, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING } },
  R: { x: { resonanceHz: 329, q: 29, delayUs: 55, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING },
    y: { resonanceHz: 327, q: 28, delayUs: 65, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING } },
};
/** Image pixels per drive volt: columns are the x and y drive axes. */
const GAIN: Record<LiveEye, [[number, number], [number, number]]> = {
  L: [[110, 6], [-5, 100]],
  R: [[-105, 4], [3, 108]],
};
/** Drive volts that centre the LED in each fovea. */
const LED: Record<LiveEye, Pt> = { L: { x: 0.12, y: -0.08 }, R: { x: -0.1, y: 0.05 } };
const WIDE_LED = { x: 200, y: 110 };

const cmul = (a: Complex, b: Complex): Complex => ({ re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re });
const cdiv = (a: Complex, b: Complex): Complex => {
  const m = b.re * b.re + b.im * b.im;
  return { re: (a.re * b.re + a.im * b.im) / m, im: (a.im * b.re - a.re * b.im) / m };
};

/** Time after a step of `stepV` from which the filtered mirror stays within
 *  half a DAC step of its target for `dwellUs`: when the controller opens a
 *  held window. */
function heldFromUs(cornerHz: number, stepV: number, dwellUs: number) {
  const holds = (t: number) => {
    for (let u = t; u <= t + dwellUs; u += 100) if (stepV * Math.abs(1 - filterStep(cornerHz, u)) > 0.5 / D_PER_VOLT) return false;
    return true;
  };
  let t = 0;
  while (!holds(t)) t += 100;
  let lo = Math.max(0, t - 100);
  while (t - lo > 1) {
    const mid = (lo + t) / 2;
    if (holds(mid)) t = mid; else lo = mid;
  }
  return t;
}

/** A rig with two mirrors, one flashing LED and a wide camera, in simulated
 *  controller time; every frame passes through the same analysis as a
 *  camera frame. */
export async function openSimRig(settings: LiveSettings, options: SimOptions = {}): Promise<Rig> {
  const { fault, paceMs = 0, ledOff = false, hotPixels = 0 } = options;
  const led = { ...LED, ...options.led };
  const width = options.width ?? 320, height = options.height ?? 240;
  const ledHz = settings.hz * (fault === "pattern" ? 0.85 : 1);
  let previews = 0;
  const skew: Record<LiveEye, number> = { L: options.psfSkew?.L ?? 1, R: options.psfSkew?.R ?? 1 };
  const swingGain: Record<LiveEye, number> = { L: options.swingGain?.L ?? 1, R: options.swingGain?.R ?? 1 };
  const periodUs = 1e6 / ledHz, onUs = periodUs * settings.dutyPct / 100;
  const ledPhaseUs = 137;
  const gainDb: Record<LiveEye, number> = { L: settings.gainDb, R: settings.gainDb };
  const amplify = (eye: LiveEye) => 10 ** ((gainDb[eye] - REFERENCE_DB) / 20);
  let seed = 12345;
  const noise = () => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const u = seed / 2 ** 32;
    seed = (seed * 1103515245 + 12345) >>> 0;
    return (u + seed / 2 ** 32 - 1) * 2.45;
  };
  const gain = Object.fromEntries(LIVE_EYES.map(eye => [eye, GAIN[eye].map(row => row.map(g => g * (fault === "axes" ? 3 : 1)))])) as
    Record<LiveEye, number[][]>;
  let nowUs = 1_000_000;
  let pose: VoltagePair = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
  let model: [MirrorRecord, MirrorRecord] | null = null;
  let commandListener: ((peak: Record<LiveEye, number>) => void) | null = null;
  /** Eye and block pairs already flown once. */
  const scanned = new Set<string>();
  const identity: RigIdentity = { controllerSerial: "SIM", cameraSerials: { L: "SIM-L", C: "SIM-C", R: "SIM-R" },
    firmware: "sim", profile: "baseline" };
  const pixels = { L: new Uint16Array(width * height), R: new Uint16Array(width * height) };
  const raster = (eye: LiveEye): DynamicsRaster => ({ width, height, max: MAX, pixels: pixels[eye] });
  const image = (eye: LiveEye, v: Pt): Pt => {
    const d = { x: v.x - led[eye].x, y: v.y - led[eye].y };
    return { x: width / 2 + gain[eye][0][0] * d.x + gain[eye][0][1] * d.y, y: height / 2 + gain[eye][1][0] * d.x + gain[eye][1][1] * d.y };
  };

  const psf = options.psf;
  const psfRadius = psf ? Math.ceil(3.5 * Math.max(...psf.map(g => g.sigmaPx))) : 0;
  const light = { L: new Float64Array(psf ? width * height : 0), R: new Float64Array(psf ? width * height : 0) };
  function clear(eye: LiveEye) {
    const p = pixels[eye], sigma = NOISE * amplify(eye);
    for (let i = 0; i < p.length; i++) p[i] = Math.max(0, Math.round(BACKGROUND + sigma * noise()));
    for (let k = 0; k < hotPixels; k++) p[(k * 7919 + 1013) % p.length] = MAX;
    light[eye].fill(0);
  }
  /** The light a wide dot stamped, through the sensor's response. */
  function develop(eye: LiveEye) {
    if (!psf) return;
    const p = pixels[eye], l = light[eye], knee = options.knee;
    for (let i = 0; i < p.length; i++) {
      if (!l[i]) continue;
      let v = p[i] + l[i];
      if (knee && v > knee.at * MAX) v = knee.at * MAX + (v - knee.at * MAX) * knee.slope;
      p[i] = Math.min(MAX, Math.round(v));
    }
  }
  function stamp(eye: LiveEye, at: Pt, counts: number) {
    const p = pixels[eye];
    if (psf) {
      // Same light as the default dot: counts × 2.9π.
      const terms = psf.map(g => ({ k: counts * 1.45 * g.share / g.sigmaPx ** 2, s: 2 * g.sigmaPx ** 2 }));
      for (let y = Math.max(0, Math.floor(at.y) - psfRadius); y <= Math.min(height - 1, at.y + psfRadius); y++)
        for (let x = Math.max(0, Math.floor(at.x) - psfRadius); x <= Math.min(width - 1, at.x + psfRadius); x++) {
          const r2 = (x - at.x) ** 2 + (y - at.y) ** 2;
          let v = 0;
          for (const t of terms) v += t.k * Math.exp(-r2 / t.s);
          light[eye][y * width + x] += v;
        }
      return;
    }
    for (let y = Math.floor(at.y) - 4; y <= at.y + 4; y++) {
      if (y < 0 || y >= height) continue;
      for (let x = Math.floor(at.x) - 4; x <= at.x + 4 * skew[eye]; x++) {
        if (x < 0 || x >= width) continue;
        const i = y * width + x;
        const sx = x >= at.x ? skew[eye] : 1;
        p[i] = Math.min(MAX, p[i] + Math.round(counts * Math.exp(-(((x - at.x) / sx) ** 2 + (y - at.y) ** 2) / 2.9)));
      }
    }
  }
  /** Light the LED adds over [rise, fall]: a stamp at each moment of each pulse. */
  function expose(eye: LiveEye, riseUs: number, fallUs: number, mirrorAt: (t: number) => Pt, scale = 1) {
    clear(eye);
    if (ledOff) return;
    const counts = BRIGHT * (options.brightness ?? 1) * scale * amplify(eye);
    const reflection = (v: Pt) => { const at = image(eye, v); return { x: at.x - width / 4, y: at.y }; };
    let lit = false;
    for (let k = Math.floor((riseUs - ledPhaseUs) / periodUs) - 1; ledPhaseUs + k * periodUs <= fallUs; k++) {
      const start = Math.max(riseUs, ledPhaseUs + k * periodUs - onUs / 2), end = Math.min(fallUs, ledPhaseUs + k * periodUs + onUs / 2);
      if (end <= start) continue;
      lit ||= end - start > onUs / 4;
      const parts = Math.max(1, Math.ceil((end - start) / 20));
      for (let j = 0; j < parts; j++) {
        const v = mirrorAt(start + (j + 0.5) * (end - start) / parts), share = counts * (end - start) / onUs / parts;
        stamp(eye, image(eye, v), share);
        if (fault === "aim") stamp(eye, reflection(v), share);
      }
    }
    develop(eye);
    if (options.darkStray && !lit) {
      const p = pixels[eye], at = { x: Math.round(width * 0.9), y: Math.round(height * 0.1) };
      for (let y = at.y - 3; y <= at.y + 3; y++) for (let x = at.x - 3; x <= at.x + 3; x++) p[y * width + x] = BACKGROUND + 600;
    }
  }

  /** Commanded, reported and actual paths of one visit, volts against controller µs. */
  function paths(eye: LiveEye, visit: Visit, anchorUs: number) {
    const target = (visit.target as { volts: Pt }).volts;
    const shape = visit.shape?.kind === "ring" ? visit.shape : null;
    if (!shape) {
      const held = () => target;
      return { command: held, reported: held, actual: held };
    }
    const { periodUs: p, ampRad: a, ratio = 0, axisRad: theta = 0 } = shape;
    const w = 2 * Math.PI / p;
    const c = { x: { re: a * Math.cos(theta), im: ratio * a * Math.sin(theta) }, y: { re: a * Math.sin(theta), im: -ratio * a * Math.cos(theta) } };
    const hz = 1e6 / p;
    const index = eye === "L" ? 0 : 1;
    const ideal = !model || fault === "verify";
    const compensate = (axis: "x" | "y"): Complex => {
      if (ideal) return { re: 1, im: 0 };
      const r = model![index][axis];
      const value = (b: typeof r.q) => typeof b === "number" ? b : b.value;
      return response({ resonanceHz: value(r.resonanceHz), q: value(r.q), delayUs: value(r.delayUs),
        filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING }, hz);
    };
    const leadUs = ideal ? LAG_US : 0;
    const command = { x: cdiv(c.x, compensate("x")), y: cdiv(c.y, compensate("y")) };
    const real = { re: swingGain[eye], im: 0 };
    const ripple = (axis: "x" | "y"): Complex => options.ladderMisfit?.eye === eye && options.ladderMisfit.axis === axis && hz >= 190
      ? { re: 1 + 0.35 * Math.sin(0.7 * hz), im: 0 } : { re: 1, im: 0 };
    const actual = { x: cmul(cmul(cmul(command.x, response(PLANT[eye].x, hz)), real), ripple("x")),
      y: cmul(cmul(cmul(command.y, response(PLANT[eye].y, hz)), real), ripple("y")) };
    // Like the core: a lane without records reports the nominal mirror's response to its command.
    const nominal = response({ ...NOMINAL_MIRROR, delayUs: 0, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING }, hz);
    const reported = model ? c : { x: cmul(command.x, nominal), y: cmul(command.y, nominal) };
    const reportedLeadUs = model ? 0 : leadUs;
    const wave = (z: Complex, t: number) => {
      const phase = w * (t - anchorUs);
      return z.re * Math.cos(phase) - z.im * Math.sin(phase);
    };
    return {
      command: (t: number) => ({ x: target.x + wave(command.x, t + leadUs), y: target.y + wave(command.y, t + leadUs) }),
      reported: (t: number) => ({ x: target.x + wave(reported.x, t + reportedLeadUs), y: target.y + wave(reported.y, t + reportedLeadUs) }),
      actual: (t: number) => ({ x: target.x + wave(actual.x, t + leadUs), y: target.y + wave(actual.y, t + leadUs) }),
    };
  }

  function side(command: (t: number) => Pt, reported: (t: number) => Pt, riseUs: number, fallUs: number): ExposureSide {
    const segments: Segment[] = [];
    const step = 100;
    for (let t = riseUs - LAG_US - step; t < fallUs + step; t += step) {
      const d = (u: number) => { const v = command(u); return { x: v.x * D_PER_VOLT, y: v.y * D_PER_VOLT }; };
      const rate = (u: number) => { const a = d(u - 1), b = d(u + 1); return { x: (b.x - a.x) / 2, y: (b.y - a.y) / 2 }; };
      const p0 = d(t), p3 = d(t + step), r0 = rate(t), r3 = rate(t + step);
      segments.push({ tUs: t, durationUs: step, p0, p3,
        p1: { x: p0.x + r0.x * step / 3, y: p0.y + r0.y * step / 3 }, p2: { x: p3.x - r3.x * step / 3, y: p3.y - r3.y * step / 3 } });
    }
    const mirror: PathSample[] = [];
    for (let t = riseUs - 200; t <= fallUs + 200; t += 200) mirror.push({ tUs: t, ...reported(t) });
    return { riseUs, fallUs, segments, mirror };
  }

  /** Every pose held, for tests. */
  const holds: VoltagePair[] = [];
  const cut = new AbortController();
  const rig: Rig & { holds: VoltagePair[]; cutNow(reason: ControllerDisarm): void } = {
    holds,
    cut: cut.signal,
    cutNow(reason) { cut.abort(mirrorCut(reason)); },
    identity,
    stored: { L: options.stored?.L ?? null, R: options.stored?.R ?? null },
    dPerVolt: D_PER_VOLT,
    voltageLimit: 10,
    envelopeV: Math.min(10, aimLimitOf(settings)),
    slewVPerMs: 50,
    gainDb,
    gainRange: { L: { min: 0, max: MAX_GAIN_DB }, R: { min: 0, max: MAX_GAIN_DB } },
    async setGain(eye, db) { gainDb[eye] = Math.min(MAX_GAIN_DB, Math.max(0, db)); },
    baselineMm: 200,
    size: { L: { width, height, max: MAX }, R: { width, height, max: MAX }, C: { width: 320, height: 240, max: MAX } },
    nowNs: () => usToNs(nowUs),
    steeringGain: () => fault === "fit" ? undefined : { value: 0.004, min: 0.00396, max: 0.00404 },
    expectedSteps: eye => {
      const col = (k: 0 | 1) => {
        const v = { x: GAIN[eye][0][k], y: GAIN[eye][1][k] }, n = Math.hypot(v.x, v.y);
        return { x: v.x / n, y: v.y / n };
      };
      return { x: col(0), y: col(1) };
    },
    async locateWide() {
      const wide: DynamicsRaster = { width: 320, height: 240, max: MAX, pixels: new Uint16Array(320 * 240).fill(BACKGROUND) };
      const count = options.wideLeds ?? (ledOff ? 0 : 1);
      const sources = Array.from({ length: count }, (_, k) => ({ x: WIDE_LED.x + 60 * k, y: WIDE_LED.y }));
      for (const at of sources)
        for (let y = at.y - 2; y <= at.y + 2; y++)
          for (let x = at.x - 2; x <= at.x + 2; x++) wide.pixels[y * 320 + x] = 900;
      const detail = `peak change ${count ? 900 - BACKGROUND : 4}/${MAX}`;
      if (count === 1) return { spot: { ...WIDE_LED, peak: 900 }, rejection: null, candidates: [], detail: "", raster: wide, message: "" };
      return { spot: null, rejection: count ? "multiple" : "none", candidates: count ? sources : [], detail, raster: wide, message: "" };
    },
    aimPose: (_wide, distanceMm) => {
      const miss = distanceMm === null ? 1 : 0.2;
      return checkPoseWithin({ left: { x: led.L.x + 0.15 * miss, y: led.L.y - 0.1 * miss },
        right: { x: led.R.x - 0.12 * miss, y: led.R.y + 0.14 * miss } }, rig.envelopeV, 0);
    },
    refineAim(eye, held, spot) {
      const g = gain[eye], d = { x: spot.x - width / 2, y: spot.y - height / 2 };
      const det = g[0][0] * g[1][1] - g[0][1] * g[1][0];
      return checkEnvelope(eye, { x: held.x - (g[1][1] * d.x - g[0][1] * d.y) / det, y: held.y - (-g[1][0] * d.x + g[0][0] * d.y) / det },
        rig.envelopeV, 0);
    },
    async hold(to, signal) {
      signal.throwIfAborted();
      cut.signal.throwIfAborted();
      assertPoseWithin(to, rig.envelopeV);
      holds.push(to);
      pose = to;
      if (paceMs) await sleep(paceMs, undefined, { signal });
    },
    preview(eye) {
      nowUs += 1e6 / 30;
      const at = eye === "L" ? pose.left : pose.right;
      previews++;
      if (!options.flicker || previews % options.flicker) expose(eye, nowUs, nowUs + 1e6 / settings.hz, () => at);
      else expose(eye, nowUs, nowUs, () => at);
      return raster(eye);
    },
    resetPreview() {},
    async arm() {
      const timing: EyeTiming = { readoutUs: READOUT_US, minPulseUs: 20, maxPulseUs: 500_000 };
      return { L: timing, R: timing };
    },
    async expose(plan, take, done, signal, limitMs) {
      assertWithinEnvelope(plan.visits, rig.envelopeV);
      // Like the planner: a sinusoid past its acceleration cap refuses the list.
      for (const visit of plan.visits) {
        const shape = visit.shape?.kind === "ring" ? visit.shape : null;
        if (shape && shape.ampRad * (2 * Math.PI * 1e3 / shape.periodUs) ** 2 > (options.accelCapVPerMs2 ?? SIM_ACCEL_V_PER_MS2))
          throw Object.assign(new Error("Drive refused · Accel"), { refused: true });
      }
      const startUs = nowUs;
      // Each eye's mirror: the steady path of its current visit plus the
      // filter's decaying step from wherever the previous visit left it.
      const mirror: Record<LiveEye, (t: number) => Pt> = { L: () => pose.left, R: () => pose.right };
      const corner = BASELINE_FILTER_HZ * CORNER_PER_SETTING;
      const blocks = [...plan.roles.values()].flatMap(r => "block" in r ? [r.eye + r.block] : []);
      const peak: Record<LiveEye, number> = { L: 0, R: 0 };
      let count = 0;
      try {
        for (;;) {
          for (const visit of plan.visits) {
            if (done()) return true;
            if (nowUs - startUs > limitMs * 1000 || count >= EXPOSURE_CAP) return false;
            const role = plan.roles.get(visit.id!);
            if (!role) continue;
            const eye = role.eye;
            let riseUs = nowUs + (visit.settleUs ?? 0);
            if (visit.codePeriodUs) {
              const anchor = Number(visit.codeAnchorNs ?? visit.phaseAnchorNs ?? 0n) / 1000;
              riseUs = anchor + Math.ceil((riseUs - anchor) / visit.codePeriodUs) * visit.codePeriodUs;
            }
            const path = paths(eye, visit, Number(visit.phaseAnchorNs ?? 0n) / 1000);
            const departUs = nowUs, was = mirror[eye](departUs), steady = path.actual(departUs);
            const left = { x: was.x - steady.x, y: was.y - steady.y };
            if (!visit.shape && !visit.codePeriodUs)
              riseUs = Math.max(riseUs, departUs + heldFromUs(corner, Math.hypot(left.x, left.y), visit.dwellUs ?? 0));
            const dwellUs = visit.dwellUs ?? 0;
            const fallUs = riseUs + dwellUs - (dwellUs > 25_000 ? options.longShutterTrimUs ?? 0 : 0);
            const actual = (t: number) => {
              const rest = 1 - filterStep(corner, t - departUs), at = path.actual(t);
              return { x: at.x + left.x * rest, y: at.y + left.y * rest };
            };
            mirror[eye] = actual;
            for (let t = riseUs; t <= fallUs; t += 100) {
              const c = path.command(t);
              peak[eye] = Math.max(peak[eye], Math.abs(c.x), Math.abs(c.y));
            }
            commandListener?.({ ...peak });
            assertCommandWithin(peak, rig.envelopeV);
            const saturate = fault === "scan" && "block" in role && role.block === 0 && eye === "L" && !scanned.has("L0");
            expose(eye, riseUs, fallUs, actual, saturate ? 8 : 1);
            nowUs = fallUs + READOUT_US;
            const lost = (options.restLossFromBlock !== undefined && "kind" in role && role.kind === "rest" &&
              (role as unknown as { block: number }).block >= options.restLossFromBlock) ||
              (!!options.swingLoss && "role" in role && (role as { role: string }).role === "swing");
            await take({ exposureId: ++count, role, raster: () => lost ? null : raster(eye),
              side: side(path.command, path.reported, riseUs, fallUs) });
            if (count % 16 === 0) await sleep(paceMs, undefined, { signal });
            signal.throwIfAborted();
          }
        }
      } finally {
        for (const key of blocks) scanned.add(key);
      }
    },
    useMirror(pair) { model = pair; },
    watchCommand(cb) { commandListener = cb; },
    checkProfile() {},
    async close() { pose = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } }; },
  };
  return rig;
}

