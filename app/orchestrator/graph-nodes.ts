// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Node declarations of `Graph.apply`, from the pipe specs the wrappers share.
// spec: docs/spec/orchestration/stream-graph.md#description

import type { Camera } from "core/Aravis";
import type { Description, Expose, Node, Output } from "core/Graph";
import { nodeId } from "@lib/orchestrator/graph-contract.js";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { frameSpec } from "./brick.js";

export type Nodes = NonNullable<Description["nodes"]>;
type Sized = Pick<Camera, "serial" | "getFeatureInt">;

/** A node's `output` and `expose` for a pipe other processes read. */
export function outputOf({ id: _, ringDepth, ...spec }: PipeSpec & { significantBits?: number }): { output: Output; expose: Expose } {
  const { significantBits: _bits, ...output } = spec;
  return { output, expose: { ringDepth } };
}

/** The RGBA8 pipe of a camera's converter. */
export function cameraPipeSpec(camera: Sized): PipeSpec {
  // Width and Height are integer GenICam nodes: the string accessor throws on them.
  return frameSpec(nodeId.convert(camera.serial), camera.getFeatureInt("Width"), camera.getFeatureInt("Height"));
}

/** A leased camera and the RGBA8 picture every view and brick reads. */
export const cameraNodes = (camera: Sized): Nodes => ({
  [nodeId.camera(camera.serial)]: { kind: "camera", params: { device: camera as Camera } },
  [nodeId.convert(camera.serial)]: {
    kind: "convert",
    inputs: [nodeId.camera(camera.serial)],
    params: {},
    ...outputOf(cameraPipeSpec(camera)),
  } satisfies Node,
});
