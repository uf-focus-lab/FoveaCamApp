// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Split-tracking PURE core: the geometry + per-eye visual-servo control law +
// the single-side TrackResult reducer, all side-effect-free and unit-testable
// with synthetic
// inputs (no addon, no controller, no Vue). This module is the SINGLE SOURCE for
// the shared `Eye`/`TileSize`/`PidGains` types — `contract.ts` re-imports them
// from here so the two never drift.
//
// The two eyes run INDEPENDENT single-eye servos (no stereo/vergence coupling);
// each owns its own `EyeServo` + miss counter and never touches the other side.

import type { Point2d, Rect, Size } from "core/Geometry";
import type { Pos } from "@lib/eyes";

// ---- shared types (single source; re-exported by contract.ts) ---------------

/** Which fovea/mirror this state belongs to. */
export type Eye = "L" | "R";

// NB: `type` aliases (not `interface`) — object type aliases carry an implicit
// index signature, so these satisfy the contract framework's `Serializable`
// state/telemetry constraint when `contract.ts` re-imports them.

/** Tracker-template / annotation tile, in fovea image pixels. */
export type TileSize = {
  w: number;
  h: number;
};

/** Per-axis PID gains for the per-eye servo (applied identically to x & y). */
export type PidGains = {
  kp: number;
  ki: number;
  kd: number;
};

// ---- tunables ----------------------------------------------------------------

/** Default square tile edge (px) — the 512² template annotated in the view. */
export const DEFAULT_TILE = 512;
/** Drawer clamp: smallest usable tile edge (px). */
export const MIN_TILE = 64;
/** Drawer clamp: largest usable tile edge (px). */
export const MAX_TILE = 1024;

/**
 * Starting gains of the per-eye servo. Each result's error is measured from
 * where the modelled mirror pointed when its frame was exposed; half the
 * correction per result stays stable when a frame is credited to a mirror one
 * aim ahead of the real one.
 */
export const DEFAULT_GAINS: PidGains = { kp: 0.5, ki: 0, kd: 0 };

/**
 * Per-result angle step clamp for `EyeServo` (rad): a slew ceiling so a bad
 * sign or a large reacquire error can never fling the mirror. Tune on hardware.
 */
export const DEFAULT_MAX_STEP_RAD = 0.005;

/**
 * Consecutive delivered misses (armed) before the side is declared lost — the
 * `reduceResult` threshold. Matches disparity-scope's `lostTolerance` default
 * (tracker-feed.ts) so both apps agree on "how many misses is a drop".
 */
export const TRACKER_LOST_TOLERANCE = 10;

// ---- geometry ----------------------------------------------------------------

/** Row-major 2×2 matrix `[[a,b],[c,d]]` (a=[0], b=[1], c=[2], d=[3]). */
export type Mat2 = readonly [number, number, number, number];

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Arm ROI centered on `center`, then SHIFTED (never shrunk) to lie fully inside
 * `[0,0,frame]`. If the tile is larger than the frame on an axis, that axis is
 * clamped to the frame extent and centered (origin 0). Rounds to integer px.
 * Postcondition (the `arm()` precondition): `0 ≤ x`, `0 ≤ y`,
 * `x+width ≤ frame.width`, `y+height ≤ frame.height` — never partial/negative.
 */
export function tileRect(center: Point2d, tile: TileSize, frame: Size): Rect {
  const fw = Math.round(frame.width);
  const fh = Math.round(frame.height);
  // Clamp the tile to the frame (oversize → frame extent), then shift-to-fit.
  const width = Math.min(Math.round(tile.w), fw);
  const height = Math.min(Math.round(tile.h), fh);
  const x = clamp(Math.round(center.x - width / 2), 0, fw - width);
  const y = clamp(Math.round(center.y - height / 2), 0, fh - height);
  return { x, y, width, height };
}

/**
 * Apply the 2×2 inverse Jacobian `jInv` (rad-per-px, `[[a,b],[c,d]]`) to a
 * pixel error → an angle error. The session supplies `jInv` from the fovea
 * intrinsics.
 */
export function applyJInv(errPx: Point2d, jInv: Mat2): Point2d {
  const [a, b, c, d] = jInv;
  return {
    x: a * errPx.x + b * errPx.y,
    y: c * errPx.x + d * errPx.y,
  };
}

// ---- per-eye visual servo ----------------------------------------------------

/**
 * Per-eye visual servo: independent PID (per axis) over the `jInv`-mapped
 * ANGLE error, emitting a per-result angle DELTA clamped to ±`maxStep`.
 * Integrator + derivative are taken on the angle error; conditional-integration anti-windup
 * freezes the integrator while the step is saturated in the same direction
 * (never letting it wind up), and `reset()` zeroes all state on (re)arm.
 * `dtSec ≤ 0` skips the D/I update and returns a P-only (still clamped) step.
 */
export class EyeServo {
  private gains: PidGains;
  private readonly maxStep: number;
  private ix = 0;
  private iy = 0;
  private ex = 0; // last angle error x
  private ey = 0; // last angle error y

  constructor(gains: PidGains, maxStep: number) {
    this.gains = { ...gains };
    this.maxStep = Math.abs(maxStep);
  }

  setGains(g: PidGains): void {
    this.gains = { ...g };
  }

  /** Zero the integrator and last-error (call on every (re)arm). */
  reset(): void {
    this.ix = 0;
    this.iy = 0;
    this.ex = 0;
    this.ey = 0;
  }

  /** Angle DELTA to add this result. `errPx` = tracked center − frame center. */
  step(errPx: Point2d, jInv: Mat2, dtSec: number): Pos {
    return this.stepAngle(applyJInv(errPx, jInv), dtSec);
  }

  /** Angle DELTA for an angle error. */
  stepAngle(err: Pos, dtSec: number): Pos {
    return {
      x: this.axis(err.x, "x", dtSec),
      y: this.axis(err.y, "y", dtSec),
    };
  }

  private axis(e: number, axis: "x" | "y", dtSec: number): number {
    const { kp, ki, kd } = this.gains;
    const max = this.maxStep;

    // dt ≤ 0 (first tick / stalled clock): P-only, touch no state.
    if (!(dtSec > 0)) {
      return clamp(kp * e, -max, max);
    }

    const prevErr = axis === "x" ? this.ex : this.ey;
    const prevI = axis === "x" ? this.ix : this.iy;

    const deriv = (e - prevErr) / dtSec;
    const nextI = prevI + e * dtSec;
    const unclamped = kp * e + ki * nextI + kd * deriv;
    const out = clamp(unclamped, -max, max);

    // Conditional-integration anti-windup: commit the integrator update only
    // when the step is NOT saturated, OR when this error would UNWIND it (its
    // sign opposes the saturated output). Otherwise freeze — no windup.
    const saturated = out !== unclamped;
    const commit = !saturated || Math.sign(e) !== Math.sign(unclamped);
    const i = commit ? nextI : prevI;

    if (axis === "x") {
      this.ix = i;
      this.ex = e;
    } else {
      this.iy = i;
      this.ey = e;
    }
    return out;
  }
}

// ---- single-side TrackResult reducer ----------------------------------------

/** Per-side routing sinks — mirror of disparity-scope's handlers, one eye. */
export interface SideHandlers {
  /** A found result while armed — `center`/`bbox` in fovea image px. */
  onTrack(c: Point2d, b: Rect, exposedNs: bigint): void;
  /** An OVERRIDDEN result — `c` is the drag point (bypasses the armed gate). */
  onDrag(c: Point2d): void;
  /** `TRACKER_LOST_TOLERANCE` consecutive armed misses reached. */
  onLost(): void;
}

/**
 * Route ONE side's `TrackResult` (disparity-scope tracker-feed shape, single
 * eye) and return the new consecutive-miss count:
 *  - `overridden` → `onDrag(center)` (guarded) and reset misses to 0;
 *  - `!armed` → ignore, misses UNCHANGED (a future re-arm starts fresh);
 *  - armed & found w/ center+bbox → `onTrack`, reset misses to 0;
 *  - armed miss (not found / missing geometry) → misses+1, firing `onLost`
 *    once the count reaches `TRACKER_LOST_TOLERANCE` (returns misses+1 either
 *    way — the caller stops servoing on the lost edge).
 */
export function reduceResult(
  r: { found: boolean; center: Point2d | null; bbox: Rect | null; overridden: boolean; deviceTimestamp: bigint },
  armed: boolean,
  misses: number,
  handlers: SideHandlers,
): number {
  if (r.overridden) {
    if (r.center) handlers.onDrag(r.center);
    return 0;
  }
  if (!armed) return misses;
  if (r.found && r.center && r.bbox) {
    handlers.onTrack(r.center, r.bbox, r.deviceTimestamp);
    return 0;
  }
  const next = misses + 1;
  if (next >= TRACKER_LOST_TOLERANCE) handlers.onLost();
  return next;
}

/**
 * The eye's next target from one result: the frame's error added to where the
 * mirror pointed when the frame was exposed gives the target's direction, and
 * the servo moves the current target toward it, each step within the slew
 * clamp. A result from a frame exposed before an earlier aim landed measures
 * the same direction, so it never adds that aim's correction again.
 */
export function servoAim(servo: EyeServo, current: Pos, atExposure: Pos, errRad: Pos, dtSec: number): Pos {
  const step = servo.stepAngle({ x: atExposure.x + errRad.x - current.x, y: atExposure.y + errRad.y - current.y }, dtSec);
  return { x: current.x + step.x, y: current.y + step.y };
}
