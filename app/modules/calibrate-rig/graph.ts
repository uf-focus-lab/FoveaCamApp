// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Whole Rig's stream graph: the triple's pictures and, during a run, one target
// detector per camera. spec: docs/spec/application/calibrate-rig.md

import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description } from "@orchestrator/graph";
import { tripleNodes } from "@orchestrator/graph-nodes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { TargetLayout } from "@lib/target-pattern";
import type { Role } from "./contract";

export const ROLES = ["C", "L", "R"] as const satisfies readonly Role[];
/** A marker then looks the same to all three cameras. */
const MARKER_SCALE: Record<Role, number> = { C: 1, L: 1 / 8, R: 1 / 8 };

/** `layout` is what the display shows; without one nothing detects. */
export function rigGraph(triple: CalibratedTriple, layout: TargetLayout | null): Description {
  const { nodes, labels } = tripleNodes(triple, false);
  if (layout)
    for (const role of ROLES) {
      const { serial } = triple.leases[role].camera;
      nodes[nodeId.target(serial)] = { kind: "target", inputs: [nodeId.camera(serial)], params: { layout, markerScale: MARKER_SCALE[role] } };
    }
  return { nodes, labels };
}
