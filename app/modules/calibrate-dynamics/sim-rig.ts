// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import type { MirrorRecord, Visit } from "core/Motion";
import type { RigIdentity } from "./contract";
import { analyzeFrame } from "./live-camera";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, response, type Complex, type PlantAxis } from "./plant";
import type { PathSample, Pt, StepId } from "./procedure";
import type { EyeTiming, ExposureSide, FrameAnalysis, Rig } from "./rig";
import { LIVE_EYES, type LiveEye, type LiveSettings, type Segment, type VoltagePair } from "./study";
import type { DynamicsRaster } from "./types";

/** A step the simulated rig fails, each the way a real rig most often does:
 *  aim saturates the foveas, the LED flashes 15 % slow, the drive gain
 *  carries the amplitude out of frame, the first block saturates once, no
 *  gain source exists for the record, and the planner ignores the record. */
export type SimFault = StepId;
export type SimOptions = { fault?: SimFault; width?: number; height?: number; paceMs?: number };

const MAX = 4095;
const D_PER_VOLT = 1000;
const LAG_US = 5350;
const BACKGROUND = 60;
/** LED counts of one whole pulse; two pulses in one held exposure stay unclipped. */
const BRIGHT = 1800;
const READOUT_US = 4000;
/** Exposures one call flies before it reports running out of time. */
const EXPOSURE_CAP = 600;
const PLANT: Record<LiveEye, Record<"x" | "y", PlantAxis>> = {
  L: { x: { resonanceHz: 520, q: 12, delayUs: 60, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING },
    y: { resonanceHz: 610, q: 14, delayUs: 70, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING } },
  R: { x: { resonanceHz: 480, q: 10, delayUs: 55, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING },
    y: { resonanceHz: 560, q: 11, delayUs: 65, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING } },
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

/** A rig with two mirrors, one flashing LED and a wide camera, in simulated
 *  controller time; every frame passes through the same analysis as a
 *  camera frame. */
export async function openSimRig(settings: LiveSettings, options: SimOptions = {}): Promise<Rig> {
  const { fault, paceMs = 0 } = options;
  const width = options.width ?? 320, height = options.height ?? 240;
  const ledHz = settings.hz * (fault === "pattern" ? 0.85 : 1);
  const periodUs = 1e6 / ledHz, onUs = periodUs * settings.dutyPct / 100;
  const ledPhaseUs = 137;
  const bright = fault === "aim" ? 6 * BRIGHT : BRIGHT;
  const gain = Object.fromEntries(LIVE_EYES.map(eye => [eye, GAIN[eye].map(row => row.map(g => g * (fault === "axes" ? 3 : 1)))])) as
    Record<LiveEye, number[][]>;
  let nowUs = 1_000_000;
  let pose: VoltagePair = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
  let model: [MirrorRecord, MirrorRecord] | null = null;
  /** Eye and block pairs already flown once. */
  const scanned = new Set<string>();
  const identity: RigIdentity = { controllerSerial: "SIM", cameraSerials: { L: "SIM-L", C: "SIM-C", R: "SIM-R" },
    firmware: "sim", profile: "baseline" };
  const pixels = { L: new Uint16Array(width * height), R: new Uint16Array(width * height) };
  const raster = (eye: LiveEye): DynamicsRaster => ({ width, height, max: MAX, pixels: pixels[eye] });
  const image = (eye: LiveEye, v: Pt): Pt => {
    const d = { x: v.x - LED[eye].x, y: v.y - LED[eye].y };
    return { x: width / 2 + gain[eye][0][0] * d.x + gain[eye][0][1] * d.y, y: height / 2 + gain[eye][1][0] * d.x + gain[eye][1][1] * d.y };
  };

  function clear(eye: LiveEye) {
    const p = pixels[eye];
    for (let i = 0; i < p.length; i++) p[i] = BACKGROUND + ((i * 2654435761) >>> 28);
  }
  function stamp(eye: LiveEye, at: Pt, counts: number) {
    const p = pixels[eye];
    for (let y = Math.floor(at.y) - 4; y <= at.y + 4; y++) {
      if (y < 0 || y >= height) continue;
      for (let x = Math.floor(at.x) - 4; x <= at.x + 4; x++) {
        if (x < 0 || x >= width) continue;
        const i = y * width + x;
        p[i] = Math.min(MAX, p[i] + Math.round(counts * Math.exp(-((x - at.x) ** 2 + (y - at.y) ** 2) / 2.9)));
      }
    }
  }
  /** Light the LED adds over [rise, fall]: a stamp at each moment of each pulse. */
  function expose(eye: LiveEye, riseUs: number, fallUs: number, mirrorAt: (t: number) => Pt, counts = bright) {
    clear(eye);
    for (let k = Math.floor((riseUs - ledPhaseUs) / periodUs) - 1; ledPhaseUs + k * periodUs <= fallUs; k++) {
      const start = Math.max(riseUs, ledPhaseUs + k * periodUs - onUs / 2), end = Math.min(fallUs, ledPhaseUs + k * periodUs + onUs / 2);
      if (end <= start) continue;
      const parts = Math.max(1, Math.ceil((end - start) / 20));
      for (let j = 0; j < parts; j++) stamp(eye, image(eye, mirrorAt(start + (j + 0.5) * (end - start) / parts)), counts * (end - start) / onUs / parts);
    }
  }

  /** Commanded, intended and actual paths of one visit, volts against controller µs. */
  function paths(eye: LiveEye, visit: Visit, anchorUs: number) {
    const target = (visit.target as { volts: Pt }).volts;
    const shape = visit.shape?.kind === "ring" ? visit.shape : null;
    if (!shape) {
      const held = () => target;
      return { command: held, intended: held, actual: held };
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
    const actual = { x: cmul(command.x, response(PLANT[eye].x, hz)), y: cmul(command.y, response(PLANT[eye].y, hz)) };
    const wave = (z: Complex, t: number) => {
      const phase = w * (t - anchorUs);
      return z.re * Math.cos(phase) - z.im * Math.sin(phase);
    };
    return {
      command: (t: number) => ({ x: target.x + wave(command.x, t + leadUs), y: target.y + wave(command.y, t + leadUs) }),
      intended: (t: number) => ({ x: target.x + wave(c.x, t), y: target.y + wave(c.y, t) }),
      actual: (t: number) => ({ x: target.x + wave(actual.x, t + leadUs), y: target.y + wave(actual.y, t + leadUs) }),
    };
  }

  function side(command: (t: number) => Pt, intended: (t: number) => Pt, riseUs: number, fallUs: number): ExposureSide {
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
    for (let t = riseUs - 200; t <= fallUs + 200; t += 200) mirror.push({ tUs: t, ...intended(t) });
    return { riseUs, fallUs, segments, mirror };
  }

  const rig: Rig = {
    identity,
    stored: { L: null, R: null },
    dPerVolt: D_PER_VOLT,
    voltageLimit: 10,
    baselineMm: 200,
    size: { L: { width, height, max: MAX }, R: { width, height, max: MAX }, C: { width: 320, height: 240, max: MAX } },
    nowNs: () => BigInt(Math.round(nowUs * 1000)),
    steeringGain: () => fault === "fit" ? undefined : 0.004,
    expectedSteps: eye => {
      const col = (k: 0 | 1) => {
        const v = { x: GAIN[eye][0][k], y: GAIN[eye][1][k] }, n = Math.hypot(v.x, v.y);
        return { x: v.x / n, y: v.y / n };
      };
      return { x: col(0), y: col(1) };
    },
    async locateWide() {
      const wide: DynamicsRaster = { width: 320, height: 240, max: MAX, pixels: new Uint16Array(320 * 240).fill(BACKGROUND) };
      for (let y = WIDE_LED.y - 2; y <= WIDE_LED.y + 2; y++)
        for (let x = WIDE_LED.x - 2; x <= WIDE_LED.x + 2; x++) wide.pixels[y * 320 + x] = 900;
      return { spot: { ...WIDE_LED, peak: 900 }, rejection: null, raster: wide, message: "" };
    },
    aimPose: () => ({ left: { x: LED.L.x + 0.15, y: LED.L.y - 0.1 }, right: { x: LED.R.x - 0.12, y: LED.R.y + 0.14 } }),
    refineAim(eye, held, spot) {
      const g = gain[eye], d = { x: spot.x - width / 2, y: spot.y - height / 2 };
      const det = g[0][0] * g[1][1] - g[0][1] * g[1][0];
      return { x: held.x - (g[1][1] * d.x - g[0][1] * d.y) / det, y: held.y - (-g[1][0] * d.x + g[0][0] * d.y) / det };
    },
    async hold(to, signal) {
      signal.throwIfAborted();
      pose = to;
      if (paceMs) await sleep(paceMs, undefined, { signal });
    },
    preview(eye) {
      nowUs += 1e6 / 30;
      const at = eye === "L" ? pose.left : pose.right;
      expose(eye, nowUs, nowUs + 1e6 / settings.hz, () => at);
      return raster(eye);
    },
    resetPreview() {},
    async arm() {
      const timing: EyeTiming = { readoutUs: READOUT_US, minPulseUs: 20, maxPulseUs: 500_000 };
      return { L: timing, R: timing };
    },
    async expose(plan, take, done, signal, limitMs, observe) {
      const startUs = nowUs;
      const blocks = [...plan.roles.values()].flatMap(r => "block" in r ? [r.eye + r.block] : []);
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
            const fallUs = riseUs + (visit.dwellUs ?? 0);
            const path = paths(eye, visit, Number(visit.phaseAnchorNs ?? 0n) / 1000);
            const saturate = fault === "scan" && "block" in role && role.block === 0 && eye === "L" && !scanned.has("L0");
            expose(eye, riseUs, fallUs, path.actual, saturate ? 8 * BRIGHT : bright);
            nowUs = fallUs + READOUT_US;
            const analysis: FrameAnalysis = analyzeFrame(raster(eye), settings.thresholdPct);
            observe?.(eye, raster(eye), analysis);
            take({ exposureId: ++count, role, analysis, raster: () => raster(eye),
              side: side(path.command, path.intended, riseUs, fallUs) });
            if (count % 16 === 0) await sleep(paceMs, undefined, { signal });
            signal.throwIfAborted();
          }
        }
      } finally {
        for (const key of blocks) scanned.add(key);
      }
    },
    useMirror(pair) { model = pair; },
    checkProfile() {},
    async close() { pose = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } }; },
  };
  return rig;
}

