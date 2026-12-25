// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Split Tracking's stream graph: the triple's pictures and, per fovea, one object
// tracker, its servo and the way to its mirror.
// spec: docs/spec/application/split-tracking.md

import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description, Node } from "@orchestrator/graph";
import { sizeOf, tripleNodes, type TrackerType } from "@orchestrator/graph-nodes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { EYES, type Eye } from "@lib/eyes";
import { deriveFoveaIntrinsics } from "@lib/stereo";
import { matchMagnification } from "@lib/vergence/vergence";
import type { Point2d } from "core/Geometry";

export const trackerNode = (triple: CalibratedTriple, eye: Eye): string => nodeId.undistortKcf(triple.leases[eye].camera.serial);
export const servoNode = (eye: Eye): string => nodeId.win("split-tracking", "servo", eye);
export const mirrorNode = (eye: Eye): string => nodeId.win("split-tracking", "mirror", eye);

export type ServoParams = Extract<Node, { kind: "servo" }>["params"];

/** The turn one pixel of a fovea's picture takes: the picture keeps the fovea's
 *  magnification over the wide focal. Undefined without a wide intrinsic: the
 *  servo then holds. */
export function radPerPx(triple: CalibratedTriple, eye: Eye): Point2d | undefined {
  if (!triple.undistort) return undefined;
  const zoom = matchMagnification(triple.magnification[eye], 0, triple.zoomOverride);
  const { f } = deriveFoveaIntrinsics(triple.undistort, { x: 0, y: 0 }, zoom);
  return Number.isFinite(1 / f.x) && Number.isFinite(1 / f.y) ? { x: 1 / f.x, y: 1 / f.y } : undefined;
}

export function frameCenter(triple: CalibratedTriple, eye: Eye): Point2d {
  const { width, height } = sizeOf(triple.leases[eye].camera);
  return { x: width / 2, y: height / 2 };
}

/** Without a `tracker` nothing tracks and nothing steers. */
export function splitTrackingGraph(triple: CalibratedTriple, tracker: TrackerType | null, servo?: Record<Eye, ServoParams>): Description {
  const { nodes, labels, pictures } = tripleNodes(triple);
  if (!tracker || !servo) return { nodes, labels };
  for (const eye of EYES) {
    nodes[trackerNode(triple, eye)] = { kind: tracker, inputs: [pictures[eye]] };
    nodes[servoNode(eye)] = { kind: "servo", inputs: [trackerNode(triple, eye)], params: servo[eye] };
    nodes[mirrorNode(eye)] = { kind: "mirror-out", inputs: [servoNode(eye)], params: {} };
  }
  return { nodes, labels };
}
