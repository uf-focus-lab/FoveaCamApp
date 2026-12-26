// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One eye's scan profile as a motion-kernel program, and the scan the planner
// drew for it: frame period, exposure windows inside the planner's sweeps,
// valid fraction and the drawable offset path.
// spec: docs/spec/application/mirror-link.md#scan-patterns

import { usToNs } from "@lib/util/time";
import type { Point2d } from "core/Geometry";
import type { ScanProgram, ScanTiming, Shape } from "core/Motion";
import type { ScanMode, ScanProfile, ScanRefusal } from "./contract";
import { clampWindow, minCloseToOpenUs, patternOffset, phaseShiftUs, rotate, sweepUs, type WindowMarker } from "./scan";
import { rasterPhaseRad, rasterTiming } from "./raster-timing";
import { transfer, zigzagZone } from "./zigzag";

const DEG = Math.PI / 180;

/** What the app asks the kernel for. */
export type EyeScanPlan = {
  profile: ScanProfile;
  mode: ScanMode;
  shape: Shape;
  /** Snake/raster: minimum-time turns that keep `periodUs`, and the snake's rows a row and its blank apart. */
  fastest?: { periodUs: number; keepPitch?: boolean };
  /** Frame period: the exposure pattern repeats every `periodUs`. */
  periodUs: number;
  /** Shape phase zero, after the run's phase reference. */
  phaseUs: number;
  hz: number;
};

type Sweep = { startUs: number; lengthUs: number };

/** The plan as the planner drew it, in frame time. */
export type AppliedScan = {
  plan: EyeScanPlan;
  timing: ScanTiming;
  periodUs: number;
  sweeps: Sweep[];
  /** Exposures per period in the order they open, offsets from the phase anchor, inside the sweeps. */
  windows: WindowMarker[];
  /** The batch of rows each window exposes, top to bottom; a pattern without batches has one. */
  batches: number[];
  /** Constant-speed share of the frame period that the windows can use. */
  validFraction: number;
};

/** The offset path over one frame period, in degrees, with its windows; `applied` once the planner drew it. */
export type ScanScope = {
  periodUs: number;
  points: { tOffsetUs: number; x: number; y: number }[];
  markers: WindowMarker[];
  sweeps: Sweep[];
  validFraction: number | null;
};

/** The sawtooth's placeholder flyback: `fastest` replaces it with the
 *  planner's minimum-time turn and stretches the sweep over the rest. */
export const SAW_FLYBACK_US = 8000;

export function eyeScanPlan(p: ScanProfile): EyeScanPlan {
  if (p.scan_mode === "zigzag") {
    const { periodUs } = rasterTiming(p);
    return {
      profile: p, mode: "zigzag",
      shape: {
        kind: "snake", rows: p.zigzag_rows, rowUs: p.zigzag_row_duration_us,
        blankUs: p.zigzag_row_blank_us, flybackUs: p.zigzag_flyback_blank_us,
        ampXRad: p.zigzag_amp_x * DEG, ampYRad: p.zigzag_amp_y * DEG,
      },
      fastest: { periodUs, keepPitch: true },
      periodUs,
      phaseUs: phaseShiftUs(periodUs, rasterPhaseRad(p)),
      hz: 1e6 / periodUs,
    };
  }
  if (p.scan_mode === "sawtooth") {
    const periodUs = sweepUs(p.scan_hz);
    const flybackUs = Math.min(SAW_FLYBACK_US, Math.floor(periodUs / 2));
    return {
      profile: p, mode: "sawtooth",
      shape: {
        kind: "raster", rows: 1, rowUs: periodUs - flybackUs, blankUs: 0, flybackUs,
        ampXRad: p.scan_amp * DEG, ampYRad: 0, axisRad: p.scan_axis_deg * DEG,
      },
      fastest: { periodUs },
      periodUs,
      phaseUs: phaseShiftUs(periodUs, p.scan_phase),
      hz: p.scan_hz,
    };
  }
  const orbitUs = sweepUs(p.scan_hz);
  return {
    profile: p, mode: "ellipse",
    shape: {
      kind: "ring", periodUs: orbitUs, ampRad: p.scan_amp * DEG,
      ratio: p.scan_ratio, axisRad: p.scan_axis_deg * DEG,
    },
    // One frame every two orbits: the second orbit covers the readout.
    periodUs: 2 * orbitUs,
    phaseUs: phaseShiftUs(orbitUs, p.scan_phase),
    hz: p.scan_hz,
  };
}

/** `keepTurns` flies an edit in progress on the turns last found. */
export function scanProgram(plan: EyeScanPlan, center: Point2d, keepTurns = false): ScanProgram {
  return {
    shape: plan.shape,
    center: { angles: { x: center.x, y: center.y } },
    ...(plan.fastest ? { fastest: plan.fastest, ...(keepTurns && { keepTurns }) } : {}),
  };
}

/** Room left past the readout for the host-to-controller clock mapping: a
 *  fixed part (µs), and the clocks' drift apart over the frame. */
const READOUT_ROOM_US = 20;
const CLOCK_DRIFT = 1e-4;

/** `windows` with each one closing `readoutUs` before the next opens,
 *  shortened at its end where it would not. */
function clearReadout(windows: WindowMarker[], periodUs: number, readoutUs: number): WindowMarker[] {
  const opens = windows.map(w => ((w.tOffsetUs % periodUs) + periodUs) % periodUs);
  const order = opens.map((_, i) => i).sort((a, b) => opens[a]! - opens[b]!);
  const out = windows.map(w => ({ ...w }));
  const roomUs = READOUT_ROOM_US + CLOCK_DRIFT * periodUs;
  order.forEach((i, k) => {
    const next = k + 1 < order.length ? opens[order[k + 1]!]! : opens[order[0]!]! + periodUs;
    const over = opens[i]! + out[i]!.pulseUs + readoutUs + roomUs - next;
    if (over > 0) out[i]!.pulseUs = Math.max(1, out[i]!.pulseUs - Math.ceil(over));
  });
  return out;
}

/** The windows of a drawn scan: the ring's first orbit, the sawtooth's
 *  `saw_window` of its sweep as far as the readout before the next leaves,
 *  the snake's batches from the first row's sweep to the last row's. Batches
 *  that open within `readoutUs` of the previous close alternate frames: even
 *  batches in one, then odd in the next. */
export function appliedScan(plan: EyeScanPlan, timing: ScanTiming, readoutUs = 0): AppliedScan {
  const p = plan.profile;
  let periodUs = plan.mode === "ellipse" ? 2 * timing.periodUs : timing.periodUs;
  const sweeps = timing.sweeps.map(s => ({ startUs: s.startUs, lengthUs: s.lengthUs }));
  let windows: WindowMarker[] = [], batches = [0];
  if (plan.mode === "ellipse") {
    windows = sweeps.map(s => ({ tOffsetUs: s.startUs, pulseUs: s.lengthUs }));
  } else if (plan.mode === "sawtooth" && sweeps[0]) {
    const s = sweeps[0];
    const [w0, w1] = clampWindow(p.saw_window);
    const start = Math.round(s.startUs + w0 * s.lengthUs);
    windows = [{ tOffsetUs: start, pulseUs: Math.max(1, Math.round(s.startUs + w1 * s.lengthUs) - start) }];
    if (readoutUs > 0) windows = clearReadout(windows, periodUs, readoutUs);
  } else if (plan.mode === "zigzag" && sweeps.length) {
    const n = sweeps.length, batch = p.zigzag_batch_rows || n, strideUs = timing.rowUs + timing.turnUs;
    // The first and last rows run on into the flyback, out of the picture:
    // they are exposed as far as their neighbours.
    const next = sweeps[1], before = sweeps[n - 2];
    const topUs = Math.max(sweeps[0]!.startUs, next ? next.startUs - strideUs : -Infinity);
    const endUs = Math.min(sweeps[n - 1]!.startUs + sweeps[n - 1]!.lengthUs, before ? before.startUs + before.lengthUs + strideUs : Infinity);
    for (let first = 0; first < n; first += batch) {
      const last = Math.min(n, first + batch) - 1;
      const start = first ? sweeps[first]!.startUs : topUs;
      windows.push({ tOffsetUs: start, pulseUs: (last < n - 1 ? sweeps[last]!.startUs + sweeps[last]!.lengthUs : endUs) - start });
    }
    batches = windows.map((_, k) => k);
    if (readoutUs > 0 && minCloseToOpenUs(periodUs, windows) < readoutUs) {
      const odd = windows.filter((_, k) => k % 2).map(w => ({ ...w, tOffsetUs: w.tOffsetUs + periodUs }));
      batches = [...batches.filter(k => k % 2 === 0), ...batches.filter(k => k % 2)];
      windows = clearReadout([...windows.filter((_, k) => k % 2 === 0), ...odd], 2 * periodUs, readoutUs);
      periodUs *= 2;
    }
  }
  return { plan, timing, periodUs, sweeps, windows, batches, validFraction: timing.validFraction * timing.periodUs / periodUs };
}

/** One controller tick: windows closer than this are the same window. */
const TICK_US = 50;

/** `next` with the windows of `previous` where they are the same, so an edit
 *  that leaves the exposures alone leaves their requests, arming and pipes. */
export function keepWindows(previous: AppliedScan, next: AppliedScan): AppliedScan {
  const kept = previous.periodUs === next.periodUs && previous.windows.length === next.windows.length &&
    previous.windows.every((w, i) => Math.abs(w.tOffsetUs - next.windows[i]!.tOffsetUs) <= TICK_US &&
      Math.abs(w.pulseUs - next.windows[i]!.pulseUs) <= TICK_US);
  return kept ? { ...next, windows: previous.windows } : next;
}

const PATH_KEYS = ["scan_amp", "scan_ratio", "scan_axis_deg", "zigzag_amp_x", "zigzag_amp_y"] as const;

/** Whether two plans differ only in where the path goes, not in when it is there. */
export function sameTiming(a: EyeScanPlan, b: EyeScanPlan): boolean {
  const timing = ({ profile }: EyeScanPlan) => JSON.stringify(profile, (key, value) =>
    (PATH_KEYS as readonly string[]).includes(key) ? undefined : value);
  return timing(a) === timing(b);
}

/** Part of the size asked for that the windows cover, averaged over the rows;
 *  a ring's, of its orbit. */
export function exposedSpan({ plan, timing, sweeps, windows }: AppliedScan): number {
  const { periodUs, rowUs, turnUs, reach } = timing;
  if (plan.mode === "ellipse") return Math.min(1, windows.reduce((sum, w) => sum + w.pulseUs, 0) / periodUs);
  const size = (row: number, us: number) =>
    Math.min(1, Math.max(-1, reach * (2 * (us - row * (rowUs + turnUs)) / rowUs - 1)));
  const covered = sweeps.map((s, row) => windows.reduce((sum, w) => {
    const openUs = w.tOffsetUs % periodUs;
    const from = Math.max(s.startUs, openUs), to = Math.min(s.startUs + s.lengthUs, openUs + w.pulseUs);
    return to > from ? sum + (size(row, to) - size(row, from)) / 2 : sum;
  }, 0));
  return covered.length ? Math.min(1, covered.reduce((a, b) => a + b, 0) / covered.length) : 0;
}

const EXACT = { fastest: false, reach: 1, toleranceD: 0, residualD: 0, residualRad: 0, limitUse: { acceleration: 0, slew: 0, voltage: 0 } };

/** What the drawing assumes before the planner answers: the authored rows,
 *  an instant sawtooth return, a whole-orbit ring sweep. */
export function nominalTiming(plan: EyeScanPlan): ScanTiming {
  const p = plan.profile;
  if (plan.mode === "zigzag") {
    const { rows, strideUs, periodUs } = rasterTiming(p);
    const rowUs = p.zigzag_row_duration_us;
    return {
      periodUs, rows, rowUs, turnUs: p.zigzag_row_blank_us, backUs: periodUs - rows * strideUs + p.zigzag_row_blank_us,
      sweeps: Array.from({ length: rows }, (_, k) => ({ startUs: k * strideUs, lengthUs: rowUs })),
      validFraction: rows * rowUs / periodUs, ...EXACT,
    };
  }
  const periodUs = plan.mode === "ellipse" ? plan.periodUs / 2 : plan.periodUs;
  return {
    periodUs, rows: plan.mode === "ellipse" ? 0 : 1, rowUs: periodUs, turnUs: 0, backUs: 0,
    sweeps: [{ startUs: 0, lengthUs: periodUs }], validFraction: 1, ...EXACT,
  };
}

/** The offset (rad) at `tUs` into the frame period of a drawn scan. */
export function scanOffsetAt(scan: AppliedScan, tUs: number): Point2d {
  // The path repeats every program period, the exposures maybe every two.
  const { plan, sweeps, timing: { reach, rowUs, turnUs, periodUs } } = scan;
  const p = plan.profile;
  const t = ((tUs % periodUs) + periodUs) % periodUs;
  if (plan.mode === "ellipse")
    return patternOffset("ellipse", t / periodUs, p.scan_axis_deg, p.scan_amp * reach, p.scan_ratio);
  const snake = plan.mode === "zigzag";
  const ax = (snake ? p.zigzag_amp_x : p.scan_amp) * reach * DEG;
  const ay = snake ? p.zigzag_amp_y * reach * DEG : 0;
  const rows = sweeps.length;
  const startX = (k: number) => (snake && k % 2 ? ax : -ax);
  const rowY = (k: number) => (rows === 1 ? 0 : ay * (2 * k / (rows - 1) - 1));
  // Row `k` crosses its amplitude in `rowUs`; its sweep, where the mirror
  // holds that line, may run past either end of it.
  const speed = (k: number) => -2 * startX(k) / Math.max(1, rowUs);
  const lineX = (k: number, at: number) => startX(k) + speed(k) * (at - k * (rowUs + turnUs));
  const axis = snake ? 0 : p.scan_axis_deg;
  for (let k = 0; k < rows; k++) {
    const s = sweeps[k]!;
    const at = t > s.startUs + s.lengthUs ? t - periodUs : t;
    if (at >= s.startUs && at <= s.startUs + s.lengthUs)
      return rotate({ x: lineX(k, at), y: rowY(k) }, axis);
  }
  // In a turn: from the end of the sweep before `t` to the start of the next.
  let k = rows - 1;
  while (k > 0 && sweeps[k]!.startUs > t) k--;
  if (sweeps[k]!.startUs > t) k = rows - 1;
  const next = (k + 1) % rows;
  const endUs = sweeps[k]!.startUs + sweeps[k]!.lengthUs;
  const gap = ((sweeps[next]!.startUs - endUs) % periodUs + periodUs) % periodUs || periodUs;
  const f = Math.min(1, ((t - endUs) % periodUs + periodUs) % periodUs / gap);
  return rotate({
    x: transfer(lineX(k, endUs), lineX(next, sweeps[next]!.startUs), speed(k), speed(next), gap, f),
    y: transfer(rowY(k), rowY(next), 0, 0, gap, f),
  }, axis);
}

/** Offsets for drawing: the ring as a closed loop, the sawtooth as its
 *  sweep, the snake as the corners of its zone (`zone`). */
export function planPath(plan: EyeScanPlan, n: number): { offsets: Point2d[]; closed: boolean; zone: boolean } {
  const p = plan.profile;
  if (plan.mode === "zigzag") return { offsets: zigzagZone(p) ?? [], closed: true, zone: true };
  if (plan.mode === "sawtooth") {
    const a = p.scan_amp * DEG;
    return { offsets: [rotate({ x: -a, y: 0 }, p.scan_axis_deg), rotate({ x: a, y: 0 }, p.scan_axis_deg)], closed: false, zone: false };
  }
  const closed = p.scan_ratio > 0;
  const count = Math.max(3, n);
  return {
    offsets: Array.from({ length: count }, (_, k) =>
      patternOffset("ellipse", closed ? k / count : k / (2 * (count - 1)), p.scan_axis_deg, p.scan_amp, p.scan_ratio)),
    closed,
    zone: false,
  };
}

/** The path a drawn scan flies: its plan's path at the size drawn, closed onto its first point. */
export function flownPath({ plan, timing: { reach } }: AppliedScan, n: number): Point2d[] {
  const { offsets, closed } = planPath(plan, n);
  const flown = offsets.map(o => ({ x: o.x * reach, y: o.y * reach }));
  return closed && flown[0] ? [...flown, flown[0]] : flown;
}

/** The exposed stretches of the path, one polyline per window. */
export function scanWindowPaths(scan: AppliedScan, n: number): Point2d[][] {
  if (scan.plan.mode === "zigzag") return [];
  return scan.windows.map((w) => {
    const count = Math.max(2, Math.ceil((w.pulseUs / scan.periodUs) * n * 2) + 1);
    return Array.from({ length: count }, (_, i) =>
      scanOffsetAt(scan, w.tOffsetUs + (w.pulseUs * i) / (count - 1)));
  });
}

/** The scope of a drawn scan; `applied` false draws the nominal timing with no valid fraction. */
export function scanScope(scan: AppliedScan, applied: boolean, samples = 96): ScanScope {
  const knots = scan.sweeps.flatMap(s => [s.startUs, s.startUs + s.lengthUs]);
  const times = [...new Set([
    ...Array.from({ length: samples }, (_, k) => (k * scan.periodUs) / samples),
    ...knots.filter(t => t <= scan.periodUs), scan.periodUs,
  ])].sort((a, b) => a - b);
  return {
    periodUs: scan.periodUs,
    points: times.map((t) => {
      const o = scanOffsetAt(scan, t);
      return { tOffsetUs: t, x: o.x / DEG, y: o.y / DEG };
    }),
    markers: scan.windows.map((w) => ({ ...w })),
    sweeps: applied ? scan.sweeps : [],
    validFraction: applied ? scan.validFraction : null,
  };
}

/** The idle preview: the plan drawn on its nominal timing. */
export function nominalScan(plan: EyeScanPlan): AppliedScan {
  return appliedScan(plan, nominalTiming(plan));
}

const MODE_KEYS: Record<ScanMode, { range: string[]; shape: string[] }> = {
  ellipse: { range: ["scan_amp"], shape: ["scan_hz", "scan_ratio", "scan_axis_deg"] },
  sawtooth: { range: ["scan_amp"], shape: ["scan_hz", "scan_axis_deg"] },
  zigzag: {
    range: ["zigzag_amp_x", "zigzag_amp_y"],
    shape: ["zigzag_rows", "zigzag_row_duration_us", "zigzag_row_blank_us", "zigzag_flyback_blank_us"],
  },
};

/**
 * The controls a refusal belongs to: the shape keys edited since the
 * accepted program, else the amplitudes of a path leaving the mirror's range
 * or every shape key.
 */
export function refusalFor(fault: string, next: ScanProfile, accepted: ScanProfile | null): ScanRefusal {
  const { range, shape } = MODE_KEYS[next.scan_mode];
  const keys = [...range, ...shape];
  const changed = accepted && accepted.scan_mode === next.scan_mode
    ? keys.filter((key) => (accepted as Record<string, unknown>)[key] !== (next as Record<string, unknown>)[key])
    : [];
  return { fault, keys: changed.length ? changed : fault === "Range" ? range : keys };
}

/** The earliest instant of the series `firstNs + k·periodNs` (any integer k) at or after `fromNs`. */
export function nextSlotNs(firstNs: bigint, periodNs: bigint, fromNs: bigint): bigint {
  if (firstNs >= fromNs) {
    const back = (firstNs - fromNs) / periodNs;
    return firstNs - back * periodNs;
  }
  const ahead = (fromNs - firstNs + periodNs - 1n) / periodNs;
  return firstNs + ahead * periodNs;
}
