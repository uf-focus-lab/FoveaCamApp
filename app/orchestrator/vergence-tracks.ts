// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The two planner tracks a `vergence` node feeds, and the pose they open with.
// spec: docs/spec/application/disparity-scope.md#actuation

import type { Point2d } from "core/Geometry";
import { EYES, type Eye } from "@lib/eyes";
import { fixation, vergeToDistance } from "@lib/stereo";
import type { MotionLease } from "./motion-node.js";
import { hostNowNs } from "./time-align.js";

/** The planner track of each eye. */
export const TRACK: Record<Eye, number> = { L: 1, R: 2 };

export interface TrackPose {
  /** To the target, in the wide camera's angles. */
  ray: Point2d;
  pan: Point2d;
  verge: number;
  v_shift: number;
  baselineMm: number;
  turn?: Record<Eye, Point2d>;
}

/** Stands both tracks still at `pose`, so a lane can follow them before the node's
 *  first result arrives. */
export function restTracks(lease: Pick<MotionLease, "setTrack">, { ray, pan, verge, v_shift, baselineMm, turn }: TrackPose): void {
  for (const eye of EYES)
    lease.setTrack(TRACK[eye], {
      direction: {
        x: ray.x + pan.x + (turn?.[eye].x ?? 0),
        y: ray.y + pan.y + (eye === "L" ? v_shift : -v_shift) + (turn?.[eye].y ?? 0),
      },
      velocity: { x: 0, y: 0 },
      ...fixation(vergeToDistance(verge, baselineMm)),
      atNs: hostNowNs(),
    });
}
