// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The vergence DOFs as planner track parameters: one track per eye on the
// target ray, offset by pan ± v_shift, converging at the verge distance.
// spec: docs/spec/application/disparity-scope.md#actuation

import type { Point2d } from "core/Geometry";
import { vergeToDistance } from "@lib/stereo";
import type { LeaseFault } from "@orchestrator/motion-node";
import type { PidReadout } from "./contract";

export const EYES = ["L", "R"] as const;
export type Eye = (typeof EYES)[number];

export const TRACK: Record<Eye, number> = { L: 1, R: 2 };

/** Wide-camera pinhole intrinsics, px. */
export type Pinhole = { fx: number; fy: number; cx: number; cy: number };

export interface Steering {
  /** Added to the target ray per eye (rad). */
  offset: Record<Eye, Point2d>;
  /** Convergence distance (mm); `Infinity` for parallel rays. */
  distanceMm: number;
}

export function steering(d: PidReadout, baselineMm: number): Steering {
  return {
    offset: {
      L: { x: d.panX, y: d.panY + d.v_shift },
      R: { x: d.panX, y: d.panY - d.v_shift },
    },
    distanceMm: vergeToDistance(d.verge, baselineMm),
  };
}

export function faultName(f: LeaseFault): string {
  if (f.source === "actuation") return f.detail;
  return f.kind === "plan" && f.detail ? f.detail : f.kind;
}
