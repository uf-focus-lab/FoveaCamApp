// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Scan profile ranges, normalization, and the offset geometry the views draw.
// The motion kernel plays the shapes; nothing here builds controller tables.
// spec: docs/spec/application/mirror-link.md#scan-patterns

import type { Point2d } from "core/Geometry";
import { inverseTriangulate } from "@lib/stereo";
import { VSHIFT_LIMIT_DEG } from "@lib/vergence/tuning";
import type { ScanMode, ScanWindow, ScanProfile } from "./contract";

export const SCAN_HZ_RANGE = { min: 1, max: 7812.5 } as const;
export const SCAN_HZ_DIGITS = 2;

/** Selectable scan patterns, in pane order. */
export const SCAN_MODES: readonly ScanMode[] = ["ellipse", "zigzag", "sawtooth"];

export const isScanMode = (m: unknown): m is ScanMode =>
  (SCAN_MODES as readonly unknown[]).includes(m);

/** Schedule phase (radians): shifts mirror and exposures together. */
export const SCAN_PHASE_RANGE = { min: 0, max: 2 * Math.PI } as const;
export function normalizeScanPhase(radians: number): number {
  if (!Number.isFinite(radians)) return 0;
  const turn = SCAN_PHASE_RANGE.max;
  const remainder = radians % turn;
  const phase = remainder < 0 ? remainder + turn : remainder;
  return phase === turn ? 0 : phase || 0;
}

/** Scan amplitude slider range, in degrees (the ring radius, half the sweep). */
export const SCAN_AMP_RANGE = { min: 0, max: 2 } as const;
/** Main-axis direction, degrees counter-clockwise from +x, (-180, 180]. */
export const SCAN_AXIS_RANGE = { min: -180, max: 180 } as const;
/** Ring minor/major ratio: 0 = a line along the axis, 1 = the circle. */
export const SCAN_RATIO_RANGE = { min: 0, max: 1 } as const;
/** Sawtooth return (µs) between the end of one sweep and the start of the next. */

/** Exposure window bounds as fractions of the sweep. */
export const WINDOW_MAX = 1;
export const WINDOW_MIN = 0.005;

/** Vertical-shift slider range, in degrees: the vergence loop's v_shift limit. */
export const SHIFT_RANGE_DEG = {
  min: -VSHIFT_LIMIT_DEG,
  max: VSHIFT_LIMIT_DEG,
} as const;

const DEG = Math.PI / 180;

/** Wrap any angle (degrees) into (-180, 180]. Non-finite → 0. */
export function normalizeAxisDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const r = ((deg % 360) + 360) % 360;
  return r > 180 ? r - 360 : r;
}

export function rotate(p: Point2d, deg: number): Point2d {
  const t = deg * DEG;
  const c = Math.cos(t);
  const s = Math.sin(t);
  return { x: c * p.x - s * p.y, y: s * p.x + c * p.y };
}

export function invertOffset(p: Point2d, invert: boolean): Point2d {
  return invert ? { x: -p.x, y: -p.y } : p;
}

/** One period in whole microseconds. */
export function sweepUs(hz: number): number {
  return Math.round(1e6 / hz);
}

/**
 * The offset (rad, wide angular frame) at `phase01` of one orbit or sweep:
 * the ring `R(θ)·(a cos 2πφ, ratio·a sin 2πφ)`, the sawtooth −a → +a along x.
 */
export function patternOffset(
  mode: ScanMode,
  phase01: number,
  axisDeg: number,
  ampDeg: number,
  ratio: number,
): Point2d {
  const a = ampDeg * DEG;
  if (a === 0) return { x: 0, y: 0 };
  const p = phase01 - Math.floor(phase01);
  if (mode === "sawtooth") return { x: a * (2 * p - 1), y: 0 };
  const phi = 2 * Math.PI * p;
  const r = Math.min(Math.max(ratio, SCAN_RATIO_RANGE.min), SCAN_RATIO_RANGE.max);
  return rotate({ x: a * Math.cos(phi), y: r * a * Math.sin(phi) }, axisDeg);
}

/**
 * Clamp a window to `0 ≤ w0 < w1 ≤ WINDOW_MAX` with `w1 − w0 ≥ WINDOW_MIN`.
 * An inverted pair is swapped; a too-short one grows its end (or, at the cap,
 * its start). Non-finite ends fall back to the full window.
 */
export function clampWindow(w: readonly [number, number]): ScanWindow {
  let a = Number.isFinite(w[0]) ? w[0] : 0;
  let b = Number.isFinite(w[1]) ? w[1] : WINDOW_MAX;
  if (a > b) [a, b] = [b, a];
  a = Math.min(Math.max(a, 0), WINDOW_MAX);
  b = Math.min(Math.max(b, 0), WINDOW_MAX);
  if (b - a < WINDOW_MIN) {
    b = a + WINDOW_MIN;
    while (b - a < WINDOW_MIN) b += ulp(b);
    if (b > WINDOW_MAX) {
      b = WINDOW_MAX;
      a = WINDOW_MAX - WINDOW_MIN;
      while (b - a < WINDOW_MIN) a -= ulp(a);
    }
  }
  return [a, b];
}

const ulp = (v: number): number =>
  Math.max(Math.abs(v) * Number.EPSILON, Number.MIN_VALUE);

export const WINDOW_EPS = 1e-9;

export function sameWindowValue(a: unknown, b: unknown): boolean {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === 2 &&
    b.length === 2 &&
    typeof a[0] === "number" &&
    typeof a[1] === "number" &&
    typeof b[0] === "number" &&
    typeof b[1] === "number" &&
    Math.abs(a[0] - b[0]) <= WINDOW_EPS &&
    Math.abs(a[1] - b[1]) <= WINDOW_EPS
  );
}

/** One exposure: it opens `tOffsetUs` after the period's anchor and lasts `pulseUs`. */
export type WindowMarker = { tOffsetUs: number; pulseUs: number };

/** The delay (µs) of a phase `phaseRad` within a period, wrapped into `[0, P)`. */
export function phaseShiftUs(periodUs: number, phaseRad: number): number {
  if (!Number.isFinite(phaseRad) || periodUs <= 0) return 0;
  const d = Math.round((phaseRad / (2 * Math.PI)) * periodUs);
  return ((d % periodUs) + periodUs) % periodUs;
}

/** Smallest circular time from an exposure's close to the next one's open
 *  (µs): the motion stream's trigger rule, an open inside the previous
 *  close + readout is an Overlap. */
export function minCloseToOpenUs(
  periodUs: number,
  markers: readonly WindowMarker[],
): number {
  const sorted = markers
    .map((m) => ({ open: ((m.tOffsetUs % periodUs) + periodUs) % periodUs, pulse: m.pulseUs }))
    .sort((a, b) => a.open - b.open);
  if (!sorted.length) return periodUs;
  let gap = Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const next = i + 1 < sorted.length ? sorted[i + 1]!.open : sorted[0]!.open + periodUs;
    gap = Math.min(gap, next - sorted[i]!.open - sorted[i]!.pulse);
  }
  return gap;
}

/**
 * Per-eye pointing angles for a scan offset: the offset rides the wide angular
 * frame before `inverseTriangulate`, so both eyes look at the same scene point.
 */
export function scanAngles(
  A0: Point2d,
  offset: Point2d,
  baseline: number,
  distanceMm: number,
  shiftRad = 0,
): { l: Point2d; r: Point2d } {
  const center: Point2d = { x: A0.x + offset.x, y: A0.y + offset.y };
  return inverseTriangulate(center, baseline, distanceMm, shiftRad);
}

/** Quantize a requested frequency to the precision shown in the scan controls. */
export function normalizeScanHz(value: unknown, range: { min: number; max: number } = SCAN_HZ_RANGE): number {
  const hz = typeof value === "number" && Number.isFinite(value) ? value : 50;
  const bounded = Math.min(range.max, Math.max(range.min, hz));
  const scale = 10 ** SCAN_HZ_DIGITS;
  return Math.round((bounded + bounded * Number.EPSILON) * scale) / scale;
}

export const ZIGZAG_PERIOD_US_RANGE = { min: 10_000, max: 2_000_000 } as const;
export const ZIGZAG_ROWS_RANGE = { min: 1, max: 256 } as const;
/** The raster-stack brick tells at most this many batches apart. */
export const ZIGZAG_MAX_BATCHES = ZIGZAG_ROWS_RANGE.max;

export const SCAN_PROFILE_KEYS = [
  "scan_mode", "scan_hz", "scan_phase", "scan_axis_deg", "scan_amp", "scan_ratio",
  "saw_window",
  "zigzag_period_us", "zigzag_row_duration_us", "zigzag_row_blank_us", "zigzag_flyback_blank_us",
  "zigzag_batch_rows", "zigzag_ambient", "zigzag_rows", "zigzag_amp_x", "zigzag_amp_y",
  "zigzag_row_phase", "zigzag_phase", "alternating",
] as const;

/** Normalize an entire profile at the boundary; window arrays are always copied. */
export function normalizeScanProfile(value: unknown, fallback: ScanProfile): ScanProfile {
  const p = value && typeof value === "object" ? value as Partial<ScanProfile> & { zigzag_blank_us?: unknown } : {};
  const finite = (v: unknown, d: number) => typeof v === "number" && Number.isFinite(v) ? v : d;
  const boundedInt = (v: number, min: number, max: number) =>
    Math.min(max, Math.max(min, Math.round(v)));
  const rows = boundedInt(finite(p.zigzag_rows, fallback.zigzag_rows), ZIGZAG_ROWS_RANGE.min, ZIGZAG_ROWS_RANGE.max);
  const hasExplicitTiming = [p.zigzag_row_duration_us, p.zigzag_row_blank_us, p.zigzag_flyback_blank_us]
    .some(v => typeof v === "number" && Number.isFinite(v));
  let rowDuration = fallback.zigzag_row_duration_us;
  let rowBlank = fallback.zigzag_row_blank_us;
  let flybackBlank = fallback.zigzag_flyback_blank_us;
  if (!hasExplicitTiming && (Number.isFinite(p.zigzag_period_us) || typeof p.zigzag_blank_us === "number" && Number.isFinite(p.zigzag_blank_us))) {
    // Stored profiles from before explicit intervals: the return sat outside
    // N row slots and 1/8 of each slot was the turn.
    const period = boundedInt(finite(p.zigzag_period_us, fallback.zigzag_period_us),
      Math.max(ZIGZAG_PERIOD_US_RANGE.min, rows * 144 + 120), ZIGZAG_PERIOD_US_RANGE.max);
    flybackBlank = boundedInt(finite(p.zigzag_blank_us, flybackBlank), 120, period - rows * 144);
    const stride = Math.round((period - flybackBlank) / rows);
    rowBlank = Math.round(stride / 8);
    rowDuration = stride - rowBlank;
  }
  const maxPeriod = ZIGZAG_PERIOD_US_RANGE.max;
  const maxStride = Math.floor(maxPeriod / rows);
  rowDuration = boundedInt(finite(p.zigzag_row_duration_us, rowDuration), 1, maxStride);
  rowBlank = boundedInt(finite(p.zigzag_row_blank_us, rowBlank), 0, maxStride - rowDuration);
  const rowTime = rows * (rowDuration + rowBlank);
  flybackBlank = boundedInt(finite(p.zigzag_flyback_blank_us, flybackBlank), 0, maxPeriod - rowTime);
  const saw = p.saw_window;
  return {
    zigzag_period_us: rowTime + flybackBlank,
    zigzag_row_duration_us: rowDuration,
    zigzag_row_blank_us: rowBlank,
    zigzag_flyback_blank_us: flybackBlank,
    zigzag_batch_rows: boundedInt(finite(p.zigzag_batch_rows, fallback.zigzag_batch_rows), 0, rows),
    zigzag_ambient: typeof p.zigzag_ambient === "boolean" ? p.zigzag_ambient : fallback.zigzag_ambient,
    zigzag_rows: rows,
    zigzag_amp_x: Math.min(180, Math.max(0, finite(p.zigzag_amp_x, fallback.zigzag_amp_x))),
    zigzag_amp_y: Math.min(180, Math.max(0, finite(p.zigzag_amp_y, fallback.zigzag_amp_y))),
    zigzag_row_phase: Math.max(0, Math.min(rows - 1, Math.round(finite(p.zigzag_row_phase, fallback.zigzag_row_phase)))),
    zigzag_phase: normalizeScanPhase(finite(p.zigzag_phase, fallback.zigzag_phase)),
    scan_mode: isScanMode(p.scan_mode) ? p.scan_mode : fallback.scan_mode,
    scan_hz: normalizeScanHz(p.scan_hz ?? fallback.scan_hz),
    scan_phase: normalizeScanPhase(finite(p.scan_phase, fallback.scan_phase)),
    scan_axis_deg: normalizeAxisDeg(finite(p.scan_axis_deg, fallback.scan_axis_deg)),
    scan_amp: Math.min(180, Math.max(0, finite(p.scan_amp, fallback.scan_amp))),
    scan_ratio: Math.min(1, Math.max(0, finite(p.scan_ratio, fallback.scan_ratio))),
    saw_window: clampWindow(Array.isArray(saw) && saw.length === 2 ? saw as ScanWindow : fallback.saw_window),
    alternating: typeof p.alternating === "boolean" ? p.alternating : fallback.alternating,
  };
}

export function scanProfileFromState(state: ScanProfile): ScanProfile {
  return normalizeScanProfile(state, state);
}

export function splitScanProfiles(shared: ScanProfile): { L: ScanProfile; R: ScanProfile } {
  return { L: scanProfileFromState(shared), R: scanProfileFromState(shared) };
}
