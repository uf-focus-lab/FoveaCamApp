// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Manual Control's stream graph: the center picture, both foveas warped by their
// mirror's pose, and their disparity.
// Nodes nobody reads stay parked. spec: docs/spec/application/manual-control.md#views

import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description } from "@orchestrator/graph";
import { sizeOf, stereoNode, tripleNodes } from "@orchestrator/graph-nodes";
import { SIGNED_DISPARITY_WINDOW } from "@lib/vergence/disparity-window";
import { nodeId } from "@lib/orchestrator/graph-contract";

/** The center picture views and captures use. */
export const centerPipe = ({ leases: { C }, undistort }: CalibratedTriple): string =>
  undistort ? nodeId.undistort(C.camera.serial) : nodeId.convert(C.camera.serial);

export function manualControlGraph(triple: CalibratedTriple): Description {
  const { L: { camera: L }, R: { camera: R } } = triple.leases;
  const { nodes, labels } = tripleNodes(triple, true);
  const warped = triple.undistort ? nodeId.undistort : nodeId.convert;
  return {
    nodes: { ...nodes, [nodeId.stereo("manual")]: stereoNode(warped(L.serial), warped(R.serial), sizeOf(L), SIGNED_DISPARITY_WINDOW) },
    labels,
  };
}
