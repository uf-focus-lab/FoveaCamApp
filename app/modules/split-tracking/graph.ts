// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Split Tracking's stream graph: the triple's pictures and one object tracker per
// fovea. spec: docs/spec/application/split-tracking.md

import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description } from "@orchestrator/graph";
import { tripleNodes, type TrackerType } from "@orchestrator/graph-nodes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { EYES, type Eye } from "@lib/eyes";

export const trackerNode = (triple: CalibratedTriple, eye: Eye): string => nodeId.undistortKcf(triple.leases[eye].camera.serial);

/** Without a `tracker` nothing tracks; an iteration ends with its node. */
export function splitTrackingGraph(triple: CalibratedTriple, tracker: TrackerType | null): Description {
  const { nodes, labels, pictures } = tripleNodes(triple);
  if (tracker) for (const eye of EYES) nodes[trackerNode(triple, eye)] = { kind: tracker, inputs: [pictures[eye]] };
  return { nodes, labels };
}
