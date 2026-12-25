// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A fovea's drift: the small offset in mirror angle between where the eye
// actually looks and where its steering fit says it looks, and the turn of its
// camera and mirror about the optical axis.
// spec: docs/spec/application/calibration.md#drift

import type { Point2d } from "core/Geometry";

/** Observed own angle minus the steering fit's raw angle, rad per axis. */
export type PointingDrift = Point2d & {
  /** Turn of the camera and mirror together, rad, x toward y; absent = 0. */
  roll?: number;
};

export type EyeDrifts = Record<"L" | "R", PointingDrift | null>;

export const NO_DRIFT: Readonly<Point2d> = Object.freeze({ x: 0, y: 0 });

const { tan, atan } = Math;

/** The two pointing angles alone: all that the motion kernel and the controller record know. */
export function pointingOf(drift: PointingDrift): Point2d {
  return { x: drift.x, y: drift.y };
}

/** The drift that makes `raw` look at `observed`, for an eye turned by `roll`. */
export function driftBetween(observed: Point2d, raw: Point2d, roll = 0): PointingDrift {
  if (!roll) return { x: observed.x - raw.x, y: observed.y - raw.y };
  return {
    x: atan(tan(observed.x) + roll * tan(raw.y)) - raw.x,
    y: atan(tan(observed.y) - roll * tan(raw.x)) - raw.y,
    roll,
  };
}

/** The angle the eye looks at when its fit says `raw`. */
export function withDrift(raw: Point2d, drift: PointingDrift | null | undefined): Point2d {
  const x = raw.x + (drift?.x ?? 0), y = raw.y + (drift?.y ?? 0), roll = drift?.roll;
  if (!roll) return { x, y };
  return { x: atan(tan(x) - roll * tan(raw.y)), y: atan(tan(y) + roll * tan(raw.x)) };
}

/** Each step shrinks the error by `roll`, so this reaches double precision below 0.03 rad. */
const TURN_STEPS = 10;

/** The fit's raw angle that looks at `observed`. */
export function withoutDrift(observed: Point2d, drift: PointingDrift | null | undefined): Point2d {
  const dx = drift?.x ?? 0, dy = drift?.y ?? 0, roll = drift?.roll;
  let raw = { x: observed.x - dx, y: observed.y - dy };
  if (!roll) return raw;
  for (let i = 0; i < TURN_STEPS; i++)
    raw = { x: atan(tan(observed.x) + roll * tan(raw.y)) - dx, y: atan(tan(observed.y) - roll * tan(raw.x)) - dy };
  return raw;
}

/** A fovea-to-wide homography (row-major 3×3) followed by the turn about where it puts `center`. */
export function rollHomography<H extends ArrayLike<number>>(h: H, roll: number | undefined, center: Point2d): H | number[] {
  if (!roll) return h;
  const w = h[6]! * center.x + h[7]! * center.y + h[8]!;
  const cx = (h[0]! * center.x + h[1]! * center.y + h[2]!) / w;
  const cy = (h[3]! * center.x + h[4]! * center.y + h[5]!) / w;
  const out = Array.from(h);
  for (let i = 0; i < 3; i++) {
    out[i] = h[i]! - roll * (h[3 + i]! - cy * h[6 + i]!);
    out[3 + i] = h[3 + i]! + roll * (h[i]! - cx * h[6 + i]!);
  }
  return out;
}
