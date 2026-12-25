// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Node declarations of `Graph.apply`, from the pipe specs the wrappers share.
// spec: docs/spec/orchestration/stream-graph.md#description

import type { Camera } from "core/Aravis";
import type { Expose, Node, Output } from "core/Graph";
import { nodeId } from "@lib/orchestrator/graph-contract.js";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { frameSpec } from "./brick.js";
import { compressPipeSpec } from "./compress-pipe.js";
import { CAPTURE_RING_DEPTH, rawPipeSpec, type RawGeometrySource, type RawPipeAdvertSpec } from "./raw-pipe.js";

export type Nodes = Record<string, Node>;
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

/** The full-depth pipe of each camera, by the name its frames go under. All raw
 *  nodes have a burst's ring, so a capture and a recording can share one; a ring
 *  nobody reads is never written. */
export function rawNodes(cameras: Record<string, RawGeometrySource>): { nodes: Nodes; pipes: Record<string, RawPipeAdvertSpec> } {
  const pipes: Record<string, RawPipeAdvertSpec> = {};
  const nodes: Nodes = {};
  for (const [name, camera] of Object.entries(cameras)) {
    const source = nodeId.camera(camera.serial);
    const spec = rawPipeSpec(camera, `${source}/raw`, CAPTURE_RING_DEPTH);
    pipes[name] = spec;
    nodes[source] = { kind: "camera", params: { device: camera as unknown as Camera } };
    nodes[spec.id] = { kind: "raw", inputs: [source], params: {}, ...outputOf(spec) };
  }
  return { nodes, pipes };
}

/** The zlib compressor of a raw pipe. */
export function compressedNode(source: RawPipeAdvertSpec): { node: Node; spec: RawPipeAdvertSpec } {
  const spec = compressPipeSpec(source);
  return { spec, node: { kind: "compress", inputs: [source.id], params: {}, ...outputOf(spec) } };
}

type Params<K extends Node["kind"]> = Extract<Node, { kind: K }>["params"];
export interface FrameSize {
  width: number;
  height: number;
}
export const sizeOf = (camera: Sized): FrameSize => ({
  width: camera.getFeatureInt("Width"),
  height: camera.getFeatureInt("Height"),
});

/** A camera's picture without lens distortion (`cal`) or warped by the mirror
 *  pose of each frame (`homography`). Its id is `nodeId.undistort(serial)`. */
export const undistortNode = (camera: Sized, params: Params<"undistort">): Node => ({
  kind: "undistort",
  inputs: [nodeId.convert(camera.serial)],
  params,
  ...outputOf(frameSpec("", camera.getFeatureInt("Width"), camera.getFeatureInt("Height"))),
});

/** The disparity of `left` against `right`, in pixels of the left picture. */
export const stereoNode = (left: string, right: string, max: FrameSize, params: Params<"stereo">): Node => ({
  kind: "stereo",
  inputs: [left, right],
  params,
  ...outputOf(frameSpec("", max.width, max.height, { pixelFormat: "Disparity32F", dtype: "F32", channels: 1, bytesPerElement: 4, max })),
});

export const heatmapNode = (source: string, max: FrameSize, params: Params<"heatmap">): Node => ({
  kind: "heatmap",
  inputs: [source],
  params,
  ...outputOf(frameSpec("", max.width, max.height, { max })),
});

/** Both pictures in one, as an anaglyph or their difference. */
export const compositeNode = (left: string, right: string, max: FrameSize, params: Params<"composite">): Node => ({
  kind: "composite",
  inputs: [left, right],
  params,
  ...outputOf(frameSpec("", max.width, max.height, { max })),
});
