// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Intrinsic calibration's stream graph: the selected camera and the detector that
// reads it. spec: docs/spec/application/calibration.md

import { nodeId } from "@lib/orchestrator/graph-contract";
import type { Description } from "@orchestrator/graph";
import { cameraNodes, detectService } from "@orchestrator/graph-nodes";
import type { Camera } from "core/Aravis";

export const CHECKER = nodeId.win("calibrate-intrinsic", "checker");

export function intrinsicGraph(camera: Camera, method: "CHECKER" | "MARKER"): Description {
  const nodes = cameraNodes(camera);
  if (method === "MARKER") return { nodes, services: detectService(camera) };
  return {
    nodes,
    services: { [CHECKER]: { kind: "checker", transport: "worker", output: { kind: "analysis", schema: "checker" } } },
    holds: [{ pipe: nodeId.convert(camera.serial), maxHz: Infinity, by: CHECKER, port: "C" }],
  };
}
