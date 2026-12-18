// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Homography feeder: while a triple session is active, a ~200 Hz timer reads the
// modelled mirror pose at now from the motion node, derives H per side via the
// injected computeH seam, and pushes `{hostNs, H}` into each L/R undistort
// brick's native ParamRing so its thread warps every frame with
// H(mirror(frameHostNs)). computeH → null = no push (brick meters passthrough).
// spec: docs/spec/orchestration/controller.md#homography-feeder

import type { Pose } from "core/Motion";
import { motionNode } from "./motion-node.js";
import { hostNowNs } from "./time-align.js";
import type { CoordinateConversions } from "@lib/coordinate-conversions";
import type { Pos } from "@lib/eyes";

/** Mirror pose (both eyes, volts) → the 3×3 row-major homography (9 doubles)
 *  for one side, or null when H cannot be derived — null is NOT pushed. */
export type ComputeH = (
  mirror: { left: Pos; right: Pos },
  side: "L" | "R",
) => Float64Array | null;

/** `Aravis.pushHomography`'s shape (injected — sessions pass the native fn). */
export type PushHomography = (
  pipeId: string,
  hostNs: bigint,
  h: Float64Array,
) => boolean;

export interface HomographyFeederOptions {
  /** The homography undistort brick's pipe id (`camera/<serial>/undistort`). */
  pipeId: string;
  side: "L" | "R";
  computeH: ComputeH;
  push: PushHomography;
  /** Feed period. Default 5 ms (~200 Hz). */
  intervalMs?: number;
  /** Defaults to the motion node's `poseAt`. */
  poseAt?: (hostNs: bigint) => Pose | null;
  /** Defaults to `hostNowNs`. */
  now?: () => bigint;
}

/** The modelled mirror volts of both eyes at a host time, or null before the
 *  planner has a plan for both. */
export function mirrorVoltsAt(
  poseAt: (hostNs: bigint) => Pose | null,
  hostNs: bigint,
): { left: Pos; right: Pos } | null {
  const pose = poseAt(hostNs);
  const left = pose?.left?.mirror?.volts;
  const right = pose?.right?.mirror?.volts;
  return left && right ? { left, right } : null;
}

/** Start feeding H samples into a homography undistort brick. Returns the
 *  stop disposer (idempotent) — call it BEFORE detaching the brick. */
export function startHomographyFeeder(opts: HomographyFeederOptions): () => void {
  const {
    pipeId,
    side,
    computeH,
    push,
    intervalMs = 5,
    poseAt = (hostNs: bigint) => motionNode().poseAt(hostNs),
    now = hostNowNs,
  } = opts;
  const tick = (): void => {
    const t = now();
    const mirror = mirrorVoltsAt(poseAt, t);
    if (!mirror) return;
    const h = computeH(mirror, side);
    if (h) push(pipeId, t, h);
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}

/**
 * The v1 default `computeH`, wired from the triple's calibrated conversions:
 * `A2H[side](V2A[side](volts))` — the exact volt→angle→homography chain the
 * display path already uses per fovea (`display-transport.ts`: "9-element
 * homography A2H[role](V2A[role](volts))", consumed by `wrapPerspective` on
 * that side's frame). `Mat<Float64Array>` IS a Float64Array (shape props
 * tacked on — see @lib/mat), so it feeds `pushHomography` directly.
 *
 * OPEN QUESTION (report + Stage-F rig check): `A2H` was fit by
 * `findPinholeProjection` to map fovea IMAGE points onto the flattened
 * marker-plane projection — the same matrix the display wrap applies, but
 * whether the native brick wants exactly this H or its inverse/composition
 * into wide-frame coordinates is only verifiable on the rig. The seam is
 * injected precisely so this can be swapped without touching the feeder.
 */
export function conversionComputeH(
  conv: Pick<CoordinateConversions, "A2H" | "V2A">,
): ComputeH {
  return (mirror, side) => {
    const volt = side === "L" ? mirror.left : mirror.right;
    const H =
      side === "L"
        ? conv.A2H.L(conv.V2A.L(volt))
        : conv.A2H.R(conv.V2A.R(volt));
    return H as unknown as Float64Array;
  };
}
