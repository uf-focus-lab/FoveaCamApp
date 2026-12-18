// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Undistorted-stream pipe helper: sessions advertise a first-class
// `camera/<serial>/undistort` SHM pipe (session-scoped — needs the session's center
// calibration). The native brick chains on the shared converter and is consumer-gated.
// Two variants: CENTER intrinsic undistort ({ cal }) and L/R per-frame homography
// warp ({ homography: true }): H of the linked mirror pose at each frame's time
// (`MotionLease.linkPose`), else pushed samples (`PushHomography`).
// spec: docs/spec/orchestration/pipes.md#undistort-pipe

import type { Camera } from "core/Aravis";
import type { CameraCalibration } from "core/Vision";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { nodeId } from "@lib/orchestrator/graph-contract.js";
import { createBrick, frameSpec } from "./brick.js";

/** The attach variant selector — mirrors the native `UndistortPipeOptions`
 *  minus the positional-cal form (chained bricks only). */
interface HomographyOptions {
  ringCapacity?: number;
  transparentBorder?: boolean;
}

export type UndistortAttachOptions =
  | { cal: CameraCalibration }
  | ({ homography: true } & HomographyOptions);

/** The seam this helper drives — `advertise`/`unadvertise` MUST be the pipe
 *  session handle's (discovery-mutating: renderers find the pipe via
 *  `state.pipes`), not bare native `Pipe.advertise`; `attach`/`detach` wrap
 *  `Aravis.attachUndistortPipe`/`detachUndistortPipe`. `attach`'s source is
 *  the CONVERT brick's pipeId (the brick chains on the shared converter).
 *  Injected (not imported) so sessions and their vitest never load native
 *  core. */
export interface UndistortPipeSeam {
  advertise(spec: PipeSpec): number;
  unadvertise(pipeId: string): void;
  attach(sourcePipeId: string, pipeId: string, options: UndistortAttachOptions): void;
  detach(pipeId: string): void;
}

/** `Aravis.pushHomography`'s shape: one H sample for an unlinked homography
 *  brick at a host time; false for an unknown pipe. */
export type PushHomography = (pipeId: string, hostNs: bigint, h: Float64Array) => boolean;

// Path-like node id — the single spelling lives in `nodeId` (graph-contract);
// this alias keeps call-site naming.
export const undistortPipeId = nodeId.undistort;

function attachUndistort(
  seam: UndistortPipeSeam,
  camera: Pick<Camera, "serial" | "getFeatureInt">,
  options: UndistortAttachOptions,
): string {
  const pipeId = undistortPipeId(camera.serial);
  const spec = frameSpec(pipeId, camera.getFeatureInt("Width"), camera.getFeatureInt("Height"));
  return createBrick(
    seam,
    spec,
    () => seam.attach(nodeId.convert(camera.serial), pipeId, options),
    () => seam.detach(pipeId),
  ).pipeId;
}

/** INTRINSIC variant (center camera): `cal` is the persisted CameraCalibration;
 *  the remap maps are built natively on attach. Same dims as the camera. */
export function advertiseUndistortPipe(
  seam: UndistortPipeSeam,
  camera: Pick<Camera, "serial" | "getFeatureInt">,
  cal: CameraCalibration,
): string {
  return attachUndistort(seam, camera, { cal });
}

/** HOMOGRAPHY variant (mirror-steered L/R): warped per frame by the H samples
 *  the session pushes; frames pass through untouched until samples flow. */
export function advertiseHomographyUndistortPipe(
  seam: UndistortPipeSeam,
  camera: Pick<Camera, "serial" | "getFeatureInt">,
  options: HomographyOptions = {},
): string {
  return attachUndistort(seam, camera, {
    homography: true,
    ...options,
  });
}

export function retireUndistortPipe(seam: UndistortPipeSeam, pipeId: string): void {
  try {
    seam.detach(pipeId);
  } finally {
    seam.unadvertise(pipeId);
  }
}
