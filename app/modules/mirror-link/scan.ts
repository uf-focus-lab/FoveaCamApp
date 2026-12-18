// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Scan-pattern geometry — the ellipse / line / triangle / sawtooth offset
// around the hand-aimed center, its MCU trajectory samples + trigger markers
// the exposure windows, and the per-eye angles an offset
// resolves to. Pure + Vue-free (unit-tested).
// spec: docs/spec/application/mirror-link.md#scan-patterns

import type { Point2d } from "core/Geometry";
import { inverseTriangulate } from "@lib/stereo";
import { VSHIFT_LIMIT_DEG } from "@lib/vergence/tuning";
import type { ScanMode, ScanWindow, ScanProfile } from "./contract";
import { MIN_PERIODIC_SAMPLES, validateFourierScan } from "./periodic";

/** Named scan frequency bounds before applying camera capability. One sweep
 *  needs enough microsecond timestamps for the compiler's starting grid. */
export const SCAN_HZ_RANGE = { min: 1, max: 1e6 / MIN_PERIODIC_SAMPLES } as const;
export const SCAN_HZ_DIGITS = 2;

/** Selectable scan patterns, in pane order. */
export const SCAN_MODES: readonly ScanMode[] = [
  "ellipse",
  "zigzag",
  "sawtooth",
];

/** Whether `m` names a selectable scan pattern. */
export const isScanMode = (m: unknown): m is ScanMode =>
  (SCAN_MODES as readonly unknown[]).includes(m);

/** Schedule phase (radians): delay mirror and exposures together, modulo one cycle. */
export const SCAN_PHASE_RANGE = { min: 0, max: 2 * Math.PI } as const;
export function normalizeScanPhase(radians: number): number {
  if (!Number.isFinite(radians)) return 0;
  const turn = SCAN_PHASE_RANGE.max;
  const remainder = radians % turn;
  const phase = remainder < 0 ? remainder + turn : remainder;
  return phase === turn ? 0 : phase || 0;
}
/** Signed exposure-only scheduling offset; covers the longest authored full period. */
export const SCAN_EXPOSURE_DELAY_US_RANGE = { min: -2000000, max: 2000000 } as const;
export function normalizeExposureDelayUs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(SCAN_EXPOSURE_DELAY_US_RANGE.max, Math.max(SCAN_EXPOSURE_DELAY_US_RANGE.min, Math.round(value))) : 0;
}

/** The sawtooth's commanded return (µs): zero in the driver — one tick of the
 *  trajectory clock, the smallest step a sample grid can hold (no sample may
 *  sit at `t = period`). The controller's hardware low-pass shapes the
 *  physical return (spec §scan-patterns). */
export const SAWTOOTH_RETRACE_US = 1;

/** Scan amplitude slider range, in degrees: the ellipse's semi-major radius,
 *  the triangle's half sweep. */
export const SCAN_AMP_RANGE = { min: 0, max: 2 } as const;
/** Main-axis direction range, degrees counter-clockwise from +x of the wide
 *  angular frame — the half-open interval (-180, 180]; see
 *  {@link normalizeAxisDeg}. */
export const SCAN_AXIS_RANGE = { min: -180, max: 180 } as const;

/** Ellipse minor/major ratio: 0 = a line along the axis, 1 = the circle. */
export const SCAN_RATIO_RANGE = { min: 0, max: 1 } as const;

/** Upper bound of every exposure window, as a fraction of its slope: the
 *  trigger line must be released and the capture engine idle before the next
 *  marker (the firmware pushes BUSY on a busy engine), and the camera needs its
 *  readout gap (spec §exposure-windows). */
export const WINDOW_MAX = 0.95;

/** Shortest exposure window, as a fraction of its slope (a zero-length pulse
 *  is no exposure at all) — the pane's dual slider `minGap`/step, so a value
 *  the pane can produce is never rewritten by the session's clamp. */
export const WINDOW_MIN = 0.005;

/** Vertical-shift slider range, in degrees (symmetric about 0). The slider IS
 *  the vergence loop's `v_shift` DOF, so its range is that controller's
 *  saturation limit (spec §targeting). */
export const SHIFT_RANGE_DEG = {
  min: -VSHIFT_LIMIT_DEG,
  max: VSHIFT_LIMIT_DEG,
} as const;

const DEG = Math.PI / 180;

/** Wrap any angle (degrees) into (-180, 180]. Non-finite → 0. */
export function normalizeAxisDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const r = ((deg % 360) + 360) % 360; // [0, 360)
  return r > 180 ? r - 360 : r;
}

/** Rotate `p` by `deg` counter-clockwise (+x → +y). */
function rotate(p: Point2d, deg: number): Point2d {
  const t = deg * DEG;
  const c = Math.cos(t);
  const s = Math.sin(t);
  return { x: c * p.x - s * p.y, y: s * p.x + c * p.y };
}

/** Sawtooth zero is a top-to-bottom sweep in the wide view (+angular y is
 *  down). Other families retain their established +x axis convention. */
export const patternAxisDeg = (mode: ScanMode, axisDeg: number): number =>
  axisDeg + (mode === "sawtooth" ? 90 : 0);

/** Invert in angular pattern space, before the nonlinear steering map. */
export function invertOffset(p: Point2d, invert: boolean): Point2d {
  return invert ? { x: -p.x, y: -p.y } : p;
}

/** One sweep T in whole microseconds — the MCU clock's unit. The triangle's
 *  2T period is exactly twice this, so its falling marker lands on the same
 *  grid as the rising one. */
export function sweepUs(hz: number): number {
  return Math.round(1e6 / hz);
}

/** The trajectory PERIOD in µs: T for the ellipse and the sawtooth, 2T for
 *  the triangle (one rising + one falling sweep). */
export function patternPeriodUs(mode: ScanMode, hz: number): number {
  return mode === "triangle" ? 2 * sweepUs(hz) : sweepUs(hz);
}

/** The sawtooth's FORWARD sweep Tf in µs: the period T minus
 *  {@link SAWTOOTH_RETRACE_US} — the whole period but one tick. */
export function sawtoothSweepUs(hz: number): number {
  return Math.max(sweepUs(hz) - SAWTOOTH_RETRACE_US, 1);
}

/** The SLOPE an exposure window's fractions are of (µs): the period T for the
 *  ellipse, each sweep T for the triangle, the forward sweep Tf for the
 *  sawtooth. */
export function slopeUs(mode: ScanMode, hz: number): number {
  return mode === "sawtooth" ? sawtoothSweepUs(hz) : sweepUs(hz);
}

export function normalizeTriangleRiseShare(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
}

export function triangleSweepUs(hz: number, riseShare = 0.5): [number, number] {
  const period = patternPeriodUs('triangle', hz);
  const rise = Math.round(period * normalizeTriangleRiseShare(riseShare));
  return [rise, period - rise];
}

/** Linear ramps meeting at riseShare; endpoint shares reset at the cycle seam. */
function triangleWave(phase01: number, riseShare = 0.5): number {
  const p = phase01 - Math.floor(phase01); // [0, 1)
  if (riseShare === 0) return 1 - 2 * p;
  if (riseShare === 1) return -1 + 2 * p;
  return p < riseShare ? -1 + 2 * p / riseShare : 1 - 2 * (p - riseShare) / (1 - riseShare);
}

/** The sawtooth over one period: −1 → +1 linearly over the forward share
 *  `forward` of it, then linearly back to −1 over the rest (the one-tick
 *  commanded return). */
function sawtoothWave(phase01: number, forward: number): number {
  const p = phase01 - Math.floor(phase01); // [0, 1)
  if (p < forward) return -1 + (2 * p) / forward;
  return 1 - (2 * (p - forward)) / (1 - forward);
}

/** The sawtooth's forward share of its period, Tf / T (1 without `hz`). */
const sawtoothForward = (hz: number | undefined): number =>
  hz === undefined ? 1 : sawtoothSweepUs(hz) / sweepUs(hz);

/**
 * The scan OFFSET at `phase01` ∈ [0,1) of the pattern's own period, in RADIANS
 * in the wide angular frame (`θ = axisDeg`, `a = radians(ampDeg)`):
 *
 * - ellipse: `R(θ) · (a cos 2πφ, ratio · a sin 2πφ)` — ratio 1 the circle,
 *   0 a sinusoidal line along the axis;
 * - triangle: `R(θ) · (s(φ), 0)` with `s` the −a → +a → −a triangle over 2T;
 * - sawtooth: `R(θ) · (s(φ), 0)` with `s` −a → +a over the forward sweep Tf,
 *   then back to −a in one clock tick — `hz` sets that split (the return is
 *   a fixed time).
 *
 * Zero amplitude ⇒ `{0, 0}` (the idle pose).
 */
export function patternOffset(
  mode: ScanMode,
  phase01: number,
  axisDeg: number,
  ampDeg: number,
  ratio: number,
  hz?: number,
  triRiseShare = 0.5,
): Point2d {
  const a = ampDeg * DEG;
  if (a === 0) return { x: 0, y: 0 };
  if (mode === "triangle")
    return rotate({ x: a * triangleWave(phase01, hz === undefined ? normalizeTriangleRiseShare(triRiseShare) : triangleSweepUs(hz, triRiseShare)[0] / patternPeriodUs(mode, hz)), y: 0 }, axisDeg);
  if (mode === "sawtooth")
    return rotate(
      { x: a * sawtoothWave(phase01, sawtoothForward(hz)), y: 0 },
      patternAxisDeg(mode, axisDeg),
    );
  const phi = 2 * Math.PI * phase01;
  const r = Math.min(
    Math.max(ratio, SCAN_RATIO_RANGE.min),
    SCAN_RATIO_RANGE.max,
  );
  return rotate({ x: a * Math.cos(phi), y: r * a * Math.sin(phi) }, axisDeg);
}

/**
 * Clamp a window to `0 ≤ w0 < w1 ≤ WINDOW_MAX` with `w1 − w0 ≥ WINDOW_MIN`.
 * An inverted pair is swapped; a too-short one grows its END (or, at the cap,
 * its start). Non-finite ends fall back to the full window.
 *
 * Float-safe: `(a + WINDOW_MIN) − a` can land a hair BELOW `WINDOW_MIN` (most
 * 0.005-grid starts do), so the moved end is nudged outward by one ULP at a
 * time until `w1 − w0 >= WINDOW_MIN` holds exactly, so the result passes its own check.
 * Compare windows with {@link sameWindowValue} (a tolerance), not `===`.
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

/** One unit in the last place of `v` (an upper bound — nudges may skip one
 *  representable value, never fall short). */
const ulp = (v: number): number =>
  Math.max(Math.abs(v) * Number.EPSILON, Number.MIN_VALUE);

/** Tolerance for comparing window ends: far below any pane step (0.005) and
 *  any µs of a marker, far above float noise. */
export const WINDOW_EPS = 1e-9;

/** Two windows are the same up to {@link WINDOW_EPS} per end (a clamp's ULP
 *  nudge or a client's float round-trip is not a change). False for anything
 *  that is not a 2-number array. */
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

/** The scan's window state, as the contract carries it. */
export type WindowState = {
  scan_window: ScanWindow;
  tri_window_rise: ScanWindow;
  tri_window_fall: ScanWindow;
  tri_window_sync: boolean;
  saw_window: ScanWindow;
};

/** The windows the markers are built from, in marker order and clamped: the
 *  ellipse's one, the sawtooth's one (`saw_window`), or the triangle's
 *  rising + falling pair (the falling one MIRRORS the rising one while
 *  `tri_window_sync` is on, whatever the state holds). */
export function activeWindows(mode: ScanMode, w: WindowState): ScanWindow[] {
  if (mode === "ellipse") return [clampWindow(w.scan_window)];
  if (mode === "sawtooth") return [clampWindow(w.saw_window)];
  const rise = clampWindow(w.tri_window_rise);
  return [rise, w.tri_window_sync ? rise : clampWindow(w.tri_window_fall)];
}

/** One trigger: the exposure starts `tOffsetUs` into the period and lasts
 *  `pulseUs` (TriggerWidth exposure). Whole µs, as the firmware takes them. */
export type WindowMarker = { tOffsetUs: number; pulseUs: number; sweep?: "rise" | "fall" };

/** Exposure fractions use each sweep's actual duration; raw triangle markers
 *  remain rising then falling before profile trigger selection. */
export function windowMarkers(
  mode: ScanMode,
  hz: number,
  windows: readonly ScanWindow[],
  triRiseShare = 0.5,
): WindowMarker[] {
  const S = slopeUs(mode, hz);
  const one = (start: number, w: ScanWindow, duration = S): WindowMarker => {
    const [w0, w1] = clampWindow(w);
    const t0 = start + Math.round(w0 * duration);
    const t1 = start + Math.round(w1 * duration);
    return { tOffsetUs: t0, pulseUs: Math.max(1, t1 - t0) };
  };
  const first = windows[0] ?? [0, WINDOW_MAX];
  if (mode !== "triangle") return [one(0, first)];
  const [rise, fall] = triangleSweepUs(hz, triRiseShare);
  return [one(0, first, rise), one(rise, windows[1] ?? first, fall)];
}

/** Delay exposure edges while retaining marker identity and pulse width.
 * Starts wrap into the table; a pulse may extend beyond its period. */
export function delayWindowMarkers(markers: readonly WindowMarker[], periodUs: number, delayUs: number): WindowMarker[] {
  const delay = Number.isFinite(delayUs) ? Math.round(delayUs) : 0;
  return markers.map(m => ({ ...m, tOffsetUs: ((m.tOffsetUs + delay) % periodUs + periodUs) % periodUs }));
}

/** The markers' delay (µs) for a phase `phaseRad`: `φ/2π` of the period `P`,
 *  rounded to whole µs and wrapped into `[0, P)` (2π ≡ 0). Non-finite → 0. */
export function phaseShiftUs(periodUs: number, phaseRad: number): number {
  if (!Number.isFinite(phaseRad) || periodUs <= 0) return 0;
  const d = Math.round((phaseRad / (2 * Math.PI)) * periodUs);
  return ((d % periodUs) + periodUs) % periodUs;
}

/** First whole schedule cycle at/after `earliestNs`, retaining a phase-zero
 *  reference across live phase edits. Samples and markers share this epoch. */
export function scheduleStartNs(
  referenceNs: bigint,
  earliestNs: bigint,
  periodUs: number,
  phaseRad: number,
): bigint {
  const period = BigInt(periodUs) * 1000n;
  const origin = referenceNs + BigInt(phaseShiftUs(periodUs, phaseRad)) * 1000n;
  if (origin >= earliestNs) return origin;
  return origin + ((earliestNs - origin + period - 1n) / period) * period;
}

/**
 * The Timed fallback's markers (spec §exposure-windows), from the UNSHIFTED
 * raw markers: the camera takes ONE exposure for every trigger, so every
 * marker pulses `pulseUs` (the first enabled marker's APPLIED exposure), and each is kept
 * inside its own sweep duration — `tOffset = max(slopeStart,
 * min(raw tOffset, slopeStart + WINDOW_MAX·S − pulse))` — so a longer pulse
 * moves the start earlier instead of running past the slope's cap. Should the
 * pulse STILL overrun the next marker's start (circularly — a pulse beyond
 * `WINDOW_MAX·S`), it is clamped to end there and `overrun` is set (the
 * session names it in `mismatch_reason`).
 */
export function timedWindowMarkers(
  mode: ScanMode,
  hz: number,
  raw: readonly WindowMarker[],
  pulseUs: number,
  triRiseShare = 0.5,
): { markers: WindowMarker[]; overrun: boolean } {
  const P = patternPeriodUs(mode, hz);
  const [rise, fall] = triangleSweepUs(hz, triRiseShare);
  const pulse = Math.max(1, Math.round(pulseUs));
  const placed = raw.map((m, k) => {
    const falling = m.sweep === "fall" || (!m.sweep && k === 1);
    const slopeStart = mode === "triangle" && falling ? rise : 0;
    const duration = mode === "triangle" ? (falling ? fall : rise) : slopeUs(mode, hz);
    const cap = Math.round(WINDOW_MAX * duration);
    const t = Math.max(
      slopeStart,
      Math.min(m.tOffsetUs, slopeStart + cap - pulse),
    );
    return { ...m, tOffsetUs: t, pulseUs: pulse };
  });
  let overrun = false;
  const markers = placed.map((m, k) => {
    const next = placed[k + 1]?.tOffsetUs ?? placed[0]!.tOffsetUs + P;
    if (m.tOffsetUs + m.pulseUs <= next) return m;
    overrun = true;
    return { ...m, pulseUs: Math.max(1, next - m.tOffsetUs) };
  });
  return { markers, overrun };
}

/** Smallest CIRCULAR distance between consecutive values of `ts` (µs) over a
 *  period `P` — the wrap from the last back to the first included. One value
 *  (or none) → `P`. */
function minCircularGapUs(ts: readonly number[], P: number): number {
  const s = [...ts].sort((a, b) => a - b);
  if (s.length < 2) return P;
  let gap = P;
  for (let i = 0; i < s.length; i++) {
    const next = i + 1 < s.length ? s[i + 1]! : s[0]! + P;
    gap = Math.min(gap, next - s[i]!);
  }
  return gap;
}

/** One marker's exposure as the flip brick sees it: both EDGES (µs into the
 *  period — the anchor carries `tStart` and `tEnd`, and the brick matches a
 *  frame to whichever is nearer) and whether its frames are flipped. */
export type FlipMarkerEdges = { startUs: number; endUs: number; flip: boolean };

/** Logical sweep identity survives filtering and exposure delays. Legacy markers
 *  without an identity retain the symmetric midpoint rule. */
export function markerFlipped(
  mode: ScanMode,
  periodUs: number,
  m: WindowMarker,
  invert = false,
): boolean {
  if (mode !== "triangle" || periodUs <= 0) return false;
  if (m.sweep) return (m.sweep === "fall") !== invert;
  const mid = (m.tOffsetUs + m.pulseUs / 2) % periodUs;
  return mid >= periodUs / 2 !== invert;
}

/**
 * The smallest CIRCULAR gap (µs) between the edges of two markers whose flip
 * differs: for every such ordered pair, `next marker's start − previous
 * marker's end`, the wrap from the end of the period back to its start
 * included. Overlapping exposures give 0. No pair of different flip (the
 * ellipse, or one marker) → `P`.
 */
export function minFlipEdgeGapUs(
  markers: readonly FlipMarkerEdges[],
  P: number,
): number {
  let gap = P;
  for (const a of markers)
    for (const b of markers) {
      if (a === b || a.flip === b.flip) continue;
      // `b` FOLLOWS `a` in the period: its start, unwrapped past `a`'s start.
      const next = b.startUs >= a.startUs ? b.startUs : b.startUs + P;
      gap = Math.min(gap, Math.max(0, next - a.endUs));
    }
  return gap;
}

/** Flip-brick tolerance rule (spec §triangle-flip): this fraction of
 *  `min(T, closest edge gap between markers of different flip)`... */
export const FLIP_TOLERANCE_FRACTION = 0.4;
/** ...never below this (µs) — the host↔camera clock alignment needs room... */
export const FLIP_TOLERANCE_FLOOR_US = 1000;
/** ...and never above this fraction of that edge gap. Below one half, the
 *  two markers' match bands (tolerance around each edge) never meet: a frame
 *  stamped within the tolerance of ITS marker's edge is more than the
 *  tolerance away from every edge of a marker of the other flip, so it can
 *  never match that neighbour — when its own anchor is late it is unmatched
 *  (passes unflipped), never mis-flipped. A frame stamped farther than the
 *  tolerance from its own edge has no such guarantee. */
export const FLIP_TOLERANCE_CAP_FRACTION = 0.45;

/**
 * The flip bricks' match tolerance for a run (µs). The brick matches a frame
 * to the NEAREST anchor EDGE (start or end), so the ambiguity that matters is
 * the edge gap between markers of different flip ({@link minFlipEdgeGapUs}),
 * not the marker spacing: `0.4 × min(T, gap)`, floored at
 * {@link FLIP_TOLERANCE_FLOOR_US} and capped at `0.45 × gap`. When the floor
 * exceeds the cap the windows are too close for reliable flipping at this
 * frequency: `tooClose` is set (the session flags `mismatch`; the scan still
 * runs) and the tolerance is the cap. `capUs` is that cap — the widest
 * tolerance that keeps the no-mis-flip guarantee ({@link flipRebuildNeeded}).
 */
export function flipToleranceUs(
  periodUs: number,
  sweepUs: number,
  markers: readonly FlipMarkerEdges[],
): FlipTolerance {
  const gap = minFlipEdgeGapUs(markers, periodUs);
  const cap = FLIP_TOLERANCE_CAP_FRACTION * gap;
  const want = Math.max(
    FLIP_TOLERANCE_FRACTION * Math.min(sweepUs, gap),
    FLIP_TOLERANCE_FLOOR_US,
  );
  if (FLIP_TOLERANCE_FLOOR_US > cap)
    return { toleranceUs: cap, capUs: cap, tooClose: true };
  return { toleranceUs: Math.min(want, cap), capUs: cap, tooClose: false };
}

/** A run's flip tolerance rule ({@link flipToleranceUs}), µs. */
export type FlipTolerance = {
  toleranceUs: number;
  capUs: number;
  tooClose: boolean;
};

/**
 * Whether the flip bricks, attached with `currentUs`, must be rebuilt for a
 * live window change whose rule is `next` (spec §triangle-flip). The bricks
 * are rebuilt only when the tolerance in force is UNSAFE or STALE:
 *   - tighter, when it exceeds the new cap (`0.45 × edge gap`: the
 *     no-mis-flip guarantee would no longer hold);
 *   - wider, when it is below the 1 ms floor while the floor fits under the
 *     new cap (windows dragged close, then apart again), or below half the
 *     new tolerance.
 * In between the bricks keep their value — a rebuild rebinds the views and
 * restarts the ring worker, so a window being dragged must not rebuild on
 * every throttled replace. After a rebuild (`currentUs = next.toleranceUs`)
 * none of the three holds, so the rule never oscillates.
 */
export function flipRebuildNeeded(
  currentUs: number,
  next: FlipTolerance,
): boolean {
  if (currentUs > next.capUs) return true;
  if (currentUs < FLIP_TOLERANCE_FLOOR_US && !next.tooClose) return true;
  return currentUs < next.toleranceUs / 2;
}

/**
 * The smallest END-TO-END spacing between consecutive exposures (µs, circular
 * over the period): with `TriggerOverlap = ReadOut` the next exposure may
 * start during the previous readout, but it may not END before that readout
 * is done — so this must reach the sensor's readout time (spec
 * §exposure-windows). For the triangle's two markers it is
 * `T·(1 + w1f − w1r)` or `T·(1 + w1r − w1f)`, whichever is smaller; for one
 * marker per period it is the period.
 */
export function minExposureEndSpacingUs(
  periodUs: number,
  markers: readonly WindowMarker[],
): number {
  return minCircularGapUs(
    markers.map((m) => (m.tOffsetUs + m.pulseUs) % periodUs),
    periodUs,
  );
}

/** A drawable path: offsets plus whether the renderer closes the loop. */
export type PathOffsets = { offsets: Point2d[]; closed: boolean };

/**
 * `n` points of the pattern for DRAWING (`scan_path` / `scan_path_px`): the
 * ellipse as a closed loop over one period; a ratio-0 ellipse, the triangle
 * and the sawtooth as the OPEN segment −a → +a along the axis (all trace that
 * line — the triangle out and back, the sawtooth out and retraced).
 */
export function patternPath(
  mode: ScanMode,
  axisDeg: number,
  ampDeg: number,
  ratio: number,
  n: number,
): PathOffsets {
  const line = mode !== "ellipse" || ratio <= 0;
  const offsets: Point2d[] = [];
  if (line) {
    const a = ampDeg * DEG;
    for (let k = 0; k < n; k++) {
      const s = n > 1 ? -a + (2 * a * k) / (n - 1) : 0;
      offsets.push(rotate({ x: s, y: 0 }, patternAxisDeg(mode, axisDeg)));
    }
    return { offsets, closed: false };
  }
  for (let k = 0; k < n; k++)
    offsets.push(patternOffset(mode, k / n, axisDeg, ampDeg, ratio));
  return { offsets, closed: true };
}

/**
 * Compose the per-eye pointing angles for one scan sample: the offset rides the
 * wide angular frame BEFORE `inverseTriangulate`, so both eyes trace the same
 * pattern around the same scene point. The vertical SHIFT is the same toe
 * adjustment manual-control applies (`+s` raises L and lowers R) and rides
 * `inverseTriangulate` itself, so a zero offset reduces to
 * `inverseTriangulate(A0, baseline, distanceMm, shiftRad)` — the same function
 * serves the idle pose.
 *
 * @param A0 Scan center in wide angular coordinates (rad).
 * @param offset Scan offset from {@link patternOffset} (rad).
 * @param baseline Inter-fovea baseline (mm).
 * @param distanceMm Verge distance (mm); `Infinity` ⇒ parallel gaze.
 * @param shiftRad Vertical half-shift between the foveas (rad).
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

/** Quantize requested frequency to the precision shown in the scan controls. */
export function normalizeScanHz(value: unknown, range: { min: number; max: number } = SCAN_HZ_RANGE): number {
  const hz = typeof value === "number" && Number.isFinite(value) ? value : 50;
  const bounded = Math.min(range.max, Math.max(range.min, hz));
  const scale = 10 ** SCAN_HZ_DIGITS;
  return Math.round((bounded + bounded * Number.EPSILON) * scale) / scale;
}

export const ZIGZAG_PERIOD_US_RANGE = { min: 10_000, max: 2_000_000 } as const;
export const ZIGZAG_ROWS_RANGE = { min: 1, max: 256 } as const;

export const ZIGZAG_MAX_BATCHES = ZIGZAG_ROWS_RANGE.max;

export const SCAN_PROFILE_KEYS = [
  "scan_fourier", "scan_mode", "scan_hz", "scan_phase", "scan_axis_deg", "scan_amp", "scan_ratio",
  "scan_invert", "scan_exposure_delay_us", "scan_window", "tri_window_rise",
  "tri_window_fall", "tri_window_sync", "tri_exposure_delay_us", "tri_rise_share", "tri_trigger_rise", "tri_trigger_fall", "saw_window",
  "zigzag_period_us", "zigzag_row_duration_us", "zigzag_row_blank_us", "zigzag_flyback_blank_us",
  "zigzag_batch_rows", "zigzag_ambient", "zigzag_rows", "zigzag_amp_x", "zigzag_amp_y",
  "zigzag_row_phase", "zigzag_phase", "snake_control_delay_us", "saw_control_delay_us", "alternating",
] as const;

/** Normalize an entire profile at the boundary; window arrays are always copied. */
export function normalizeScanProfile(value: unknown, fallback: ScanProfile): ScanProfile {
  const p = value && typeof value === "object" ? value as Partial<ScanProfile> & { zigzag_blank_us?: unknown } : {};
  const finite = (v: unknown, d: number) => typeof v === "number" && Number.isFinite(v) ? v : d;
  const window = (v: unknown, d: ScanWindow): ScanWindow =>
    clampWindow(Array.isArray(v) && v.length === 2 ? v as ScanWindow : d);
  const controlDelay = (value: number | null | undefined, existing: number | null | undefined) => {
    const delay = value === undefined ? existing : value;
    return delay == null ? null : normalizeExposureDelayUs(delay);
  };
  const offsets = p.tri_exposure_delay_us ?? fallback.tri_exposure_delay_us ?? [0, 0];
  const riseOffset = normalizeExposureDelayUs(Array.isArray(offsets) ? offsets[0] : 0);
  const sync = typeof p.tri_window_sync === 'boolean' ? p.tri_window_sync : fallback.tri_window_sync;
  const riseShare = normalizeTriangleRiseShare(p.tri_rise_share ?? fallback.tri_rise_share);
  const [riseUs, fallUs] = triangleSweepUs(normalizeScanHz(p.scan_hz ?? fallback.scan_hz), riseShare);
  let triggerRise = riseUs > 0 && (typeof p.tri_trigger_rise === 'boolean' ? p.tri_trigger_rise : fallback.tri_trigger_rise ?? true);
  let triggerFall = fallUs > 0 && (typeof p.tri_trigger_fall === 'boolean' ? p.tri_trigger_fall : fallback.tri_trigger_fall ?? true);
  if (!triggerRise && !triggerFall) { triggerRise = riseUs > 0; triggerFall = !triggerRise; }
  const fourier = p.scan_fourier === undefined ? fallback.scan_fourier : p.scan_fourier;
  if (fourier != null) validateFourierScan(fourier);
  const boundedInt = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, Math.round(value)));
  const rows = boundedInt(finite(p.zigzag_rows, fallback.zigzag_rows), ZIGZAG_ROWS_RANGE.min, ZIGZAG_ROWS_RANGE.max);
  const rowPhase = Math.round(finite(p.zigzag_row_phase, fallback.zigzag_row_phase));
  const hasExplicitTiming = [p.zigzag_row_duration_us, p.zigzag_row_blank_us, p.zigzag_flyback_blank_us]
    .some(value => typeof value === "number" && Number.isFinite(value));
  let rowDuration = fallback.zigzag_row_duration_us;
  let rowBlank = fallback.zigzag_row_blank_us;
  let flybackBlank = fallback.zigzag_flyback_blank_us;
  if (!hasExplicitTiming && (Number.isFinite(p.zigzag_period_us) || typeof p.zigzag_blank_us === "number" && Number.isFinite(p.zigzag_blank_us))) {
    // Legacy profiles put the return outside N row slots and reserved 1/8 of
    // each nonfinal slot for the turn. Round the shared stride to whole µs.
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
    zigzag_row_phase: Math.max(0, Math.min(rows - 1, rowPhase)),
    zigzag_phase: normalizeScanPhase(finite(p.zigzag_phase, fallback.zigzag_phase)),
    scan_fourier: fourier == null ? null : structuredClone(fourier),
    scan_mode: isScanMode(p.scan_mode) || p.scan_mode === "triangle" ? p.scan_mode : fallback.scan_mode,
    scan_hz: normalizeScanHz(p.scan_hz ?? fallback.scan_hz),
    scan_phase: normalizeScanPhase(finite(p.scan_phase, fallback.scan_phase)),
    scan_axis_deg: normalizeAxisDeg(finite(p.scan_axis_deg, fallback.scan_axis_deg)),
    scan_amp: Math.min(180, Math.max(0, finite(p.scan_amp, fallback.scan_amp))),
    scan_ratio: Math.min(1, Math.max(0, finite(p.scan_ratio, fallback.scan_ratio))),
    scan_invert: typeof p.scan_invert === "boolean" ? p.scan_invert : fallback.scan_invert,
    scan_exposure_delay_us: normalizeExposureDelayUs(finite(p.scan_exposure_delay_us, fallback.scan_exposure_delay_us)),
    scan_window: window(p.scan_window, fallback.scan_window),
    tri_rise_share: riseShare,
    tri_trigger_rise: triggerRise,
    tri_trigger_fall: triggerFall,
    tri_window_rise: window(p.tri_window_rise, fallback.tri_window_rise),
    tri_window_fall: window(p.tri_window_fall, fallback.tri_window_fall),
    tri_window_sync: typeof p.tri_window_sync === "boolean" ? p.tri_window_sync : fallback.tri_window_sync,
    tri_exposure_delay_us: [riseOffset, sync ? riseOffset : normalizeExposureDelayUs(Array.isArray(offsets) ? offsets[1] : 0)],
    saw_window: window(p.saw_window, fallback.saw_window),
    snake_control_delay_us: controlDelay(p.snake_control_delay_us, fallback.snake_control_delay_us),
    saw_control_delay_us: controlDelay(p.saw_control_delay_us, fallback.saw_control_delay_us),
    alternating: typeof p.alternating === "boolean" ? p.alternating : fallback.alternating ?? false,
  };
}

/** Copy the shared compatibility fields without retaining mutable window arrays. */
export function scanProfileFromState(state: ScanProfile): ScanProfile {
  return normalizeScanProfile(state, state);
}

export function splitScanProfiles(shared: ScanProfile): { L: ScanProfile; R: ScanProfile } {
  return { L: scanProfileFromState(shared), R: scanProfileFromState(shared) };
}
