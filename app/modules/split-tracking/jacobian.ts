// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Per-eye pixel→angle Jacobian for the split-tracking visual servo. A target at
// fovea-image pixel offset `p` from the frame center sits at gaze angle
// `angle0 + sign · p / focal` (small-angle pinhole, per axis), so the servo
// steers the eye's own angle by `sign / focal` per pixel; the motion planner
// turns angles into volts with its steering calibration.
//
// Hardware-tunable: the per-axis SIGN and the effective focal SCALE (via the
// caller's `zoom` into `deriveFoveaIntrinsics`) depend on the fovea
// camera↔mirror mounting (image flips, warp magnification).

import type { Point2d } from "core/Geometry";
import type { Mat2 } from "./tracking";

export interface EyeJInvInputs {
  /** Fovea intrinsic focal (px per radian, per axis) — `deriveFoveaIntrinsics().f`. */
  focal: Point2d;
  /** Hardware-tunable per-axis pixel→angle sign (default +1). */
  signX?: number;
  signY?: number;
}

/** 2×2 rad-per-px inverse Jacobian `[a,b,c,d]` (row-major) such that
 *  `applyJInv(errPx, jInv)` gives the angle DELTA that recenters `errPx`.
 *  Degenerate (zero / non-finite) focal ⇒ zero matrix (servo holds). */
export function eyeJInv(inp: EyeJInvInputs): Mat2 {
  const { focal } = inp;
  if (!Number.isFinite(focal.x) || !Number.isFinite(focal.y) || focal.x === 0 || focal.y === 0)
    return [0, 0, 0, 0];
  return [(inp.signX ?? 1) / focal.x, 0, 0, (inp.signY ?? 1) / focal.y];
}
