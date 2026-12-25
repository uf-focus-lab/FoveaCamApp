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

const ANGLES = { kind: "analysis", schema: "angles" } as const;

/** Without a `tracker` nothing tracks; an iteration ends with its node. */
export function splitTrackingGraph(triple: CalibratedTriple, tracker: TrackerType | null): Description {
  const { nodes, labels, pictures } = tripleNodes(triple);
  if (!tracker) return { nodes, labels };
  for (const eye of EYES) nodes[trackerNode(triple, eye)] = { kind: tracker, inputs: [pictures[eye]] };
  const services = Object.fromEntries(EYES.map((eye) => [nodeId.win("split-tracking", "servo", eye), {
    kind: "servo", transport: "js" as const, output: ANGLES,
    inputs: [{ from: trackerNode(triple, eye), port: "track", type: { kind: "track" as const } }],
  }]));
  const controller = { inputs: EYES.map((eye) => ({ from: nodeId.win("split-tracking", "servo", eye), port: eye, type: ANGLES })) };
  return { nodes, labels, services: { ...services, [nodeId.controller()]: controller } };
}
