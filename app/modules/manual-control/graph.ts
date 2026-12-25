// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Manual Control's stream graph: the center picture, both foveas warped by their
// mirror's pose, the center tile's stereo views, and the display worker's inputs.
// Nodes nobody reads stay parked. spec: docs/spec/application/manual-control.md#views

import type { CalibratedTriple } from "@orchestrator/calibration";
import type { CompositeParams } from "@orchestrator/composite-pipe";
import type { Description } from "@orchestrator/graph";
import { compositeNode, heatmapNode, sizeOf, stereoNode, tripleNodes } from "@orchestrator/graph-nodes";
import { SIGNED_DISPARITY_HEATMAP_RANGE, SIGNED_DISPARITY_WINDOW } from "@orchestrator/stereo-pipe";
import { nodeId } from "@lib/orchestrator/graph-contract";

export const DISPLAY = nodeId.win("manual-control", "display");
export const COMPOSITE = nodeId.stereo("manual-composite");
const STEREO = nodeId.stereo("manual");

/** The display worker draws for a screen. */
export const DISPLAY_HZ = 60;

/** The center picture views and captures use. */
export const centerPipe = ({ leases: { C }, undistort }: CalibratedTriple): string =>
  undistort ? nodeId.undistort(C.camera.serial) : nodeId.convert(C.camera.serial);

export function manualControlGraph(triple: CalibratedTriple, composite: CompositeParams): Description {
  const { L: { camera: L }, C: { camera: C }, R: { camera: R } } = triple.leases;
  const { nodes, labels } = tripleNodes(triple, true);
  const warped = triple.undistort ? nodeId.undistort : nodeId.convert;
  const pair = [warped(L.serial), warped(R.serial)] as const;
  const size = sizeOf(L);
  const display = (port: string, pipe: string) => ({ pipe, maxHz: DISPLAY_HZ, by: DISPLAY, port });
  return {
    nodes: {
      ...nodes,
      [STEREO]: stereoNode(...pair, size, SIGNED_DISPARITY_WINDOW),
      [nodeId.heatmap(STEREO, "view")]: heatmapNode(STEREO, size, SIGNED_DISPARITY_HEATMAP_RANGE),
      [COMPOSITE]: compositeNode(...pair, size, composite),
    },
    services: { [DISPLAY]: { kind: "display", transport: "worker" } },
    holds: [
      display("L", nodeId.convert(L.serial)),
      display("C", centerPipe(triple)),
      display("R", nodeId.convert(R.serial)),
    ],
    labels,
  };
}
