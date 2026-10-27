// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Scan-pattern geometry — the ellipse / line / triangle / sawtooth offset
// around the hand-aimed center, its MCU trajectory samples + trigger markers
// (phase-shifted), the exposure windows, and the per-eye angles an offset
// resolves to. Pure + Vue-free (unit-tested).
// spec: docs/spec/mirror-link.md#scan-patterns

import type { Point2d } from "core/Geometry";
import { inverseTriangulate } from "@lib/stereo";
import { VSHIFT_LIMIT_DEG } from "@lib/vergence/tuning";
import type { ScanMode, ScanWindow } from "./contract";

/** Scan frequency slider range (Hz) — the UI, the contract default, and the
 *  session all read this one pair. The BASE frequency: one ellipse revolution,
 *  one triangle sweep, or one sawtooth forward sweep plus its retrace. */
export const SCAN_HZ_RANGE = { min: 1, max: 100 } as const;

/** Every scan pattern family, in the pane's order. */
export const SCAN_MODES: readonly ScanMode[] = [
  "ellipse",
  "triangle",
  "sawtooth",
];

/** Whether `m` names a scan pattern family. */
export const isScanMode = (m: unknown): m is ScanMode =>
  (SCAN_MODES as readonly unknown[]).includes(m);

/** Scan phase slider range (radians): how far along the period the exposure
 *  markers are delayed. 2π ≡ 0. */
export const SCAN_PHASE_RANGE = { min: 0, max: 2 * Math.PI } as const;

/** The sawtooth's commanded return (µs): zero in the driver — one tick of the
 *  trajectory clock, the smallest step a sample grid can hold (no sample may
 *  sit at `t = period`). The controller's hardware low-pass shapes the
 *  physical return (spec §scan-patterns). */
export const SAWTOOTH_RETRACE_US = 1;

/** Scan amplitude slider range, in degrees: the ellipse's semi-major radius,
 *  the triangle's half sweep. */
export const SCAN_AMP_RANGE = { min: 0, max: 2 } as const;
/** The axis slider's range: the 0.5° grid over (-180, 180]. The left end is
 *  -179.5, not -180 (`normalizeAxisDeg` maps -180 to 180, which would send the
 *  thumb to the right edge); `setAxis` folds (-180, -179.5) onto it. */
export const AXIS_SLIDER_RANGE = { min: -179.5, max: 180 } as const;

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

/** Ellipse trajectory samples per period (linear interpolation on the MCU
 *  between them; 11 CMD_TRAJECTORY DATA chunks). */
export const ELLIPSE_SAMPLES = 128;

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

/** The triangle wave over one 2T period: −1 at phase 0, +1 at 0.5, back to −1
 *  at 1 — linear in between. */
function triangleWave(phase01: number): number {
  const p = phase01 - Math.floor(phase01); // [0, 1)
  return p < 0.5 ? -1 + 4 * p : 3 - 4 * p;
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
): Point2d {
  const a = ampDeg * DEG;
  if (a === 0) return { x: 0, y: 0 };
  if (mode === "triangle")
    return rotate({ x: a * triangleWave(phase01), y: 0 }, axisDeg);
  if (mode === "sawtooth")
    return rotate(
      { x: a * sawtoothWave(phase01, sawtoothForward(hz)), y: 0 },
      axisDeg,
    );
  const phi = 2 * Math.PI * phase01;
  const r = Math.min(
    Math.max(ratio, SCAN_RATIO_RANGE.min),
    SCAN_RATIO_RANGE.max,
  );
  return rotate({ x: a * Math.cos(phi), y: r * a * Math.sin(phi) }, axisDeg);
}

/** One trajectory sample before the angle→volt chain: the offset to command
 *  `tOffsetUs` into the period. */
export type PatternSample = { tOffsetUs: number; offset: Point2d };

/**
 * The pattern as MCU trajectory samples (`TrajectorySample`-ready once the
 * session runs each offset through the EXACT chain):
 *
 * - ellipse: {@link ELLIPSE_SAMPLES} samples, `tOffsetUs = round(k·P/N)`, each
 *   offset at the phase of its OWN rounded time (so the MCU's clock and the
 *   geometry agree exactly);
 * - triangle: exactly TWO — `t = 0: −a`, `t = T: +a`. The MCU's linear
 *   interpolation, wrapping last → first across the period boundary, IS the
 *   triangle (`step` stays false);
 * - sawtooth: exactly TWO — `t = 0: −a`, `t = Tf: +a`; the same wrap from the
 *   last sample back to the first, over `T − Tf` (one tick), IS the return.
 */
export function patternSamples(
  mode: ScanMode,
  hz: number,
  axisDeg: number,
  ampDeg: number,
  ratio: number,
): PatternSample[] {
  const P = patternPeriodUs(mode, hz);
  if (mode === "triangle") {
    const T = sweepUs(hz);
    return [
      { tOffsetUs: 0, offset: patternOffset(mode, 0, axisDeg, ampDeg, ratio) },
      {
        tOffsetUs: T,
        offset: patternOffset(mode, 0.5, axisDeg, ampDeg, ratio),
      },
    ];
  }
  if (mode === "sawtooth") {
    const Tf = sawtoothSweepUs(hz);
    return [
      {
        tOffsetUs: 0,
        offset: patternOffset(mode, 0, axisDeg, ampDeg, ratio, hz),
      },
      {
        tOffsetUs: Tf,
        offset: patternOffset(mode, Tf / P, axisDeg, ampDeg, ratio, hz),
      },
    ];
  }
  const n = Math.min(ELLIPSE_SAMPLES, P);
  const out: PatternSample[] = [];
  for (let k = 0; k < n; k++) {
    const t = Math.round((k * P) / n);
    out.push({
      tOffsetUs: t,
      offset: patternOffset(mode, t / P, axisDeg, ampDeg, ratio),
    });
  }
  return out;
}

/**
 * Clamp a window to `0 ≤ w0 < w1 ≤ WINDOW_MAX` with `w1 − w0 ≥ WINDOW_MIN`.
 * An inverted pair is swapped; a too-short one grows its END (or, at the cap,
 * its start). Non-finite ends fall back to the full window.
 *
 * Float-safe: `(a + WINDOW_MIN) − a` can land a hair BELOW `WINDOW_MIN` (most
 * 0.005-grid starts do), so the moved end is nudged outward by one ULP at a
 * time until `w1 − w0 >= WINDOW_MIN` holds exactly — the pane's `gapEdge`
 * rule (`app/src/inputs/dual-range.ts`), so the result passes its own check.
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
export type WindowMarker = { tOffsetUs: number; pulseUs: number };

/**
 * The trajectory markers for `windows` (in marker order, from
 * {@link activeWindows}), before the phase shift ({@link shiftMarkers}):
 * marker k starts at `slopeStart_k + w0 · S` and pulses `(w1 − w0) · S`, with
 * `S` the slope ({@link slopeUs}). Ellipse and sawtooth: ONE marker, slope
 * start 0. Triangle: marker 0 (rising) at `w0_rise · T`, marker 1 (falling) at
 * `T + w0_fall · T`; a missing falling window reuses the rising one.
 */
export function windowMarkers(
  mode: ScanMode,
  hz: number,
  windows: readonly ScanWindow[],
): WindowMarker[] {
  const S = slopeUs(mode, hz);
  const one = (start: number, w: ScanWindow): WindowMarker => {
    const [w0, w1] = clampWindow(w);
    const t0 = start + Math.round(w0 * S);
    const t1 = start + Math.round(w1 * S);
    return { tOffsetUs: t0, pulseUs: Math.max(1, t1 - t0) };
  };
  const first = windows[0] ?? [0, WINDOW_MAX];
  if (mode !== "triangle") return [one(0, first)];
  return [one(0, first), one(sweepUs(hz), windows[1] ?? first)];
}

/** The markers' delay (µs) for a phase `phaseRad`: `φ/2π` of the period `P`,
 *  rounded to whole µs and wrapped into `[0, P)` (2π ≡ 0). Non-finite → 0. */
export function phaseShiftUs(periodUs: number, phaseRad: number): number {
  if (!Number.isFinite(phaseRad) || periodUs <= 0) return 0;
  const d = Math.round((phaseRad / (2 * Math.PI)) * periodUs);
  return ((d % periodUs) + periodUs) % periodUs;
}

/** Every marker delayed by {@link phaseShiftUs} and wrapped into the period —
 *  a uniform CIRCULAR shift, so every spacing between markers (and every
 *  pulse) is kept; a pulse may run across the period boundary. The samples
 *  are untouched: the mirror leads the exposure by `φ/2π` of a period. */
export function shiftMarkers<M extends WindowMarker>(
  markers: readonly M[],
  periodUs: number,
  phaseRad: number,
): M[] {
  const d = phaseShiftUs(periodUs, phaseRad);
  return markers.map((m) => ({
    ...m,
    tOffsetUs: (m.tOffsetUs + d) % periodUs,
  }));
}

/**
 * The Timed fallback's markers (spec §exposure-windows), from the UNSHIFTED
 * raw markers: the camera takes ONE exposure for every trigger, so every
 * marker pulses `pulseUs` (marker 0's APPLIED exposure), and each is kept
 * inside its own slope `S` ({@link slopeUs}) — `tOffset = max(slopeStart,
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
): { markers: WindowMarker[]; overrun: boolean } {
  const T = sweepUs(hz);
  const P = patternPeriodUs(mode, hz);
  const cap = Math.round(WINDOW_MAX * slopeUs(mode, hz));
  const pulse = Math.max(1, Math.round(pulseUs));
  const placed = raw.map((m, k) => {
    const slopeStart = mode === "triangle" ? k * T : 0;
    const t = Math.max(
      slopeStart,
      Math.min(m.tOffsetUs, slopeStart + cap - pulse),
    );
    return { tOffsetUs: t, pulseUs: pulse };
  });
  let overrun = false;
  const markers = placed.map((m, k) => {
    const next = placed[k + 1]?.tOffsetUs ?? placed[0]!.tOffsetUs + P;
    if (m.tOffsetUs + m.pulseUs <= next) return m;
    overrun = true;
    return { tOffsetUs: m.tOffsetUs, pulseUs: Math.max(1, next - m.tOffsetUs) };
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

/** Whether a marker's frames are flipped (spec §triangle-flip): in the
 *  triangle, iff the sweep at its window MIDPOINT is the falling one — phase
 *  ≥ ½ of the 2T period, wherever the phase shift moved it. Never in the
 *  other modes. */
export function markerFlipped(
  mode: ScanMode,
  periodUs: number,
  m: { tOffsetUs: number; pulseUs: number },
): boolean {
  if (mode !== "triangle" || periodUs <= 0) return false;
  const mid = (m.tOffsetUs + m.pulseUs / 2) % periodUs;
  return mid >= periodUs / 2;
}

/** The flip markers of a trajectory's markers: each marker's start and end
 *  edges and its {@link markerFlipped} flag — the anchor rule of the session
 *  (spec §triangle-flip). */
export function flipEdges(
  mode: ScanMode,
  periodUs: number,
  markers: ReadonlyArray<{ tOffsetUs: number; pulseUs: number }>,
): FlipMarkerEdges[] {
  return markers.map((m) => ({
    startUs: m.tOffsetUs,
    endUs: m.tOffsetUs + m.pulseUs,
    flip: markerFlipped(mode, periodUs, m),
  }));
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
    markers.map((m) => m.tOffsetUs + m.pulseUs),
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
      offsets.push(rotate({ x: s, y: 0 }, axisDeg));
    }
    return { offsets, closed: false };
  }
  for (let k = 0; k < n; k++)
    offsets.push(patternOffset(mode, k / n, axisDeg, ampDeg, ratio));
  return { offsets, closed: true };
}

/**
 * The EXPOSED portion of the path per marker (`scan_window_px`): the offsets
 * the pattern passes through between each marker's start and end — at the
 * markers' own (phase-shifted) times, wrapping across the period boundary —
 * sampled at the drawn path's density (`n` points per period, at least 2 per
 * window).
 */
export function windowPaths(
  mode: ScanMode,
  hz: number,
  axisDeg: number,
  ampDeg: number,
  ratio: number,
  markers: readonly WindowMarker[],
  n: number,
): Point2d[][] {
  const P = patternPeriodUs(mode, hz);
  return markers.map(({ tOffsetUs, pulseUs }) => {
    const p0 = tOffsetUs / P;
    const span = pulseUs / P;
    const k = Math.max(2, Math.ceil(span * n) + 1);
    const out: Point2d[] = [];
    for (let i = 0; i < k; i++)
      out.push(
        patternOffset(
          mode,
          p0 + (span * i) / (k - 1),
          axisDeg,
          ampDeg,
          ratio,
          hz,
        ),
      );
    return out;
  });
}

/** Smallest distance (degrees) the axis handle sits from the center — the
 *  session places it at `max(amp, this)` so the handle encodes the axis
 *  direction even at amplitude 0 (spec §views). */
export const AXIS_HANDLE_MIN_DEG = 0.01;

/** The main axis's +amp end — the draggable handle (`axis_handle_px`, at
 *  `max(amp, AXIS_HANDLE_MIN_DEG)`). */
export function axisHandleOffset(axisDeg: number, ampDeg: number): Point2d {
  return rotate({ x: ampDeg * DEG, y: 0 }, axisDeg);
}

/**
 * The main-axis direction (degrees, (-180, 180]) pointing from the scan center
 * to a wide-view point, both in the WIDE ANGULAR frame (radians) — the inverse
 * of {@link axisHandleOffset}'s direction. Null when the point coincides with
 * the center (no direction).
 */
export function axisDegFromPixelRay(
  centerAngle: Point2d,
  pointAngle: Point2d,
): number | null {
  const dx = pointAngle.x - centerAngle.x;
  const dy = pointAngle.y - centerAngle.y;
  if (!(Math.hypot(dx, dy) > 0)) return null;
  return normalizeAxisDeg(Math.atan2(dy, dx) / DEG);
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
