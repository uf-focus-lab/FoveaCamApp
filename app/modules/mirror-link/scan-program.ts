// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One eye's scan profile as a motion-kernel program: the kernel shape, the
// frame period, the exposure windows (offsets from the phase anchor) and the
// drawable offset path. spec: docs/spec/application/mirror-link.md#scan-patterns

import type { Point2d } from "core/Geometry";
import type { ScanProgram, Shape } from "core/Motion";
import type { ScanMode, ScanProfile, ScanRefusal } from "./contract";
import { clampWindow, patternOffset, phaseShiftUs, sweepUs, type WindowMarker } from "./scan";
import { rasterMarkers, rasterPhaseRad, rasterTiming } from "./raster-timing";
import { zigzagDefinition, zigzagZone } from "./zigzag";

const DEG = Math.PI / 180;

export type EyeScanPlan = {
  profile: ScanProfile;
  mode: ScanMode;
  shape: Shape;
  /** Frame period: the exposure pattern repeats every `periodUs`. */
  periodUs: number;
  /** Shape phase zero, after the run's phase reference. */
  phaseUs: number;
  /** Exposures per period, offsets from the phase anchor. */
  windows: WindowMarker[];
  /** Exposed share of the period. */
  validFraction: number;
  hz: number;
};

/** The intended offset path over one frame period, in degrees, and its windows. */
export type ScanScope = {
  periodUs: number;
  points: { tOffsetUs: number; x: number; y: number }[];
  markers: WindowMarker[];
};

/** Thrown for a profile the kernel cannot draw at all. */
export class ScanShapeError extends Error {
  constructor(message: string, readonly keys: string[]) {
    super(message);
  }
}

export function sawtoothRowUs(p: ScanProfile): number {
  return sweepUs(p.scan_hz) - p.saw_return_us;
}

export function eyeScanPlan(p: ScanProfile): EyeScanPlan {
  if (p.scan_mode === "zigzag") {
    const timing = rasterTiming(p);
    const windows = rasterMarkers(p);
    return {
      profile: p, mode: "zigzag",
      shape: {
        kind: "snake", rows: p.zigzag_rows, rowUs: p.zigzag_row_duration_us,
        blankUs: p.zigzag_row_blank_us, flybackUs: p.zigzag_flyback_blank_us,
        ampXRad: p.zigzag_amp_x * DEG, ampYRad: p.zigzag_amp_y * DEG,
      },
      periodUs: timing.periodUs,
      phaseUs: phaseShiftUs(timing.periodUs, rasterPhaseRad(p)),
      windows,
      validFraction: windows.reduce((sum, w) => sum + w.pulseUs, 0) / timing.periodUs,
      hz: 1e6 / timing.periodUs,
    };
  }
  if (p.scan_mode === "sawtooth") {
    const periodUs = sweepUs(p.scan_hz);
    const rowUs = sawtoothRowUs(p);
    if (rowUs < 2) throw new ScanShapeError("The return leaves no sweep", ["saw_return_us", "scan_hz"]);
    const [w0, w1] = clampWindow(p.saw_window);
    const start = Math.round(w0 * rowUs);
    const pulse = Math.max(1, Math.round(w1 * rowUs) - start);
    return {
      profile: p, mode: "sawtooth",
      shape: {
        kind: "raster", rows: 1, rowUs, blankUs: 0, flybackUs: p.saw_return_us,
        ampXRad: p.scan_amp * DEG, ampYRad: 0,
      },
      periodUs,
      phaseUs: phaseShiftUs(periodUs, p.scan_phase),
      windows: [{ tOffsetUs: start, pulseUs: pulse }],
      validFraction: rowUs / periodUs,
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
    windows: [{ tOffsetUs: 0, pulseUs: orbitUs }],
    validFraction: 0.5,
    hz: p.scan_hz,
  };
}

export function scanProgram(plan: EyeScanPlan, center: Point2d): ScanProgram {
  return { shape: plan.shape, center: { angles: { x: center.x, y: center.y } } };
}

/** The offset (rad) at `tUs` into the frame period. */
export function planOffsetAt(plan: EyeScanPlan, tUs: number): Point2d {
  const p = plan.profile;
  const t = ((tUs % plan.periodUs) + plan.periodUs) % plan.periodUs;
  if (plan.mode === "zigzag") return zigzagDefinition(p).offsetAt(t / plan.periodUs);
  if (plan.mode === "sawtooth") {
    const rowUs = sawtoothRowUs(p), a = p.scan_amp * DEG;
    if (t <= rowUs) return { x: a * (2 * t / rowUs - 1), y: 0 };
    return { x: a * (1 - 2 * (t - rowUs) / p.saw_return_us), y: 0 };
  }
  return patternOffset("ellipse", t / (plan.periodUs / 2), p.scan_axis_deg, p.scan_amp, p.scan_ratio);
}

/** Offsets for drawing: the ring as a closed loop, the sawtooth as its
 *  sweep, the snake as the corners of its zone (`zone`). */
export function planPath(plan: EyeScanPlan, n: number): { offsets: Point2d[]; closed: boolean; zone: boolean } {
  const p = plan.profile;
  if (plan.mode === "zigzag") return { offsets: zigzagZone(p) ?? [], closed: true, zone: true };
  if (plan.mode === "sawtooth") {
    const a = p.scan_amp * DEG;
    return { offsets: [{ x: -a, y: 0 }, { x: a, y: 0 }], closed: false, zone: false };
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

/** The exposed stretches of the path, one polyline per window. */
export function planWindowPaths(plan: EyeScanPlan, n: number): Point2d[][] {
  if (plan.mode === "zigzag") return [];
  return plan.windows.map((w) => {
    const count = Math.max(2, Math.ceil((w.pulseUs / plan.periodUs) * n * 2) + 1);
    return Array.from({ length: count }, (_, i) =>
      planOffsetAt(plan, w.tOffsetUs + (w.pulseUs * i) / (count - 1)));
  });
}

export function planScope(plan: EyeScanPlan, samples = 96): ScanScope {
  const knots = plan.mode === "zigzag" ? zigzagDefinition(plan.profile).knotsUs : [];
  const times = [...new Set([
    ...Array.from({ length: samples }, (_, k) => (k * plan.periodUs) / samples),
    ...knots, plan.periodUs,
  ])].sort((a, b) => a - b);
  return {
    periodUs: plan.periodUs,
    points: times.map((t) => {
      const o = planOffsetAt(plan, t);
      return { tOffsetUs: t, x: o.x / DEG, y: o.y / DEG };
    }),
    markers: plan.windows.map((w) => ({ ...w })),
  };
}

const MODE_KEYS: Record<ScanMode, { range: string[]; timing: string[] }> = {
  ellipse: { range: ["scan_amp"], timing: ["scan_hz", "scan_ratio", "scan_axis_deg"] },
  sawtooth: { range: ["scan_amp"], timing: ["scan_hz", "saw_return_us"] },
  zigzag: {
    range: ["zigzag_amp_x", "zigzag_amp_y"],
    timing: ["zigzag_rows", "zigzag_row_duration_us", "zigzag_row_blank_us", "zigzag_flyback_blank_us"],
  },
};

/**
 * The controls a refusal belongs to: the shape keys edited since the
 * accepted program, else the keys the fault kind names for this pattern.
 */
export function refusalFor(fault: string, next: ScanProfile, accepted: ScanProfile | null): ScanRefusal {
  const { range, timing } = MODE_KEYS[next.scan_mode];
  const shapeKeys = [...range, ...timing];
  const changed = accepted && accepted.scan_mode === next.scan_mode
    ? shapeKeys.filter((key) => (accepted as Record<string, unknown>)[key] !== (next as Record<string, unknown>)[key])
    : [];
  if (changed.length) return { fault, keys: changed };
  if (fault === "Range") return { fault, keys: range };
  if (fault === "Shape") return { fault, keys: shapeKeys };
  return { fault, keys: timing };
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
