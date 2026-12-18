// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A fovea's pointing drift: a small offset in mirror angle between where the
// eye actually looks and where its steering fit says it looks.
// spec: docs/spec/application/calibration.md#drift

import type { Point2d } from "core/Geometry";

/** Observed own angle minus the steering fit's raw angle, rad per axis. */
export type PointingDrift = Point2d;

export type EyeDrifts = Record<"L" | "R", PointingDrift | null>;

export const NO_DRIFT: PointingDrift = Object.freeze({ x: 0, y: 0 });

/** The drift that makes `raw` look at `observed`. */
export function driftBetween(observed: Point2d, raw: Point2d): PointingDrift {
  return { x: observed.x - raw.x, y: observed.y - raw.y };
}

/** The angle the eye looks at when its fit says `raw`. */
export function withDrift(raw: Point2d, drift: PointingDrift | null | undefined): Point2d {
  return { x: raw.x + (drift?.x ?? 0), y: raw.y + (drift?.y ?? 0) };
}

/** The fit's raw angle that looks at `observed`. */
export function withoutDrift(observed: Point2d, drift: PointingDrift | null | undefined): Point2d {
  return { x: observed.x - (drift?.x ?? 0), y: observed.y - (drift?.y ?? 0) };
}
