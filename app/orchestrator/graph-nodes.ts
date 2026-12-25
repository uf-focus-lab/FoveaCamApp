// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Node declarations of `Graph.apply`, from the specs of the pipes they publish.
// spec: docs/spec/orchestration/stream-graph.md#description

import type { Camera } from "core/Aravis";
import type { Expose, Node, Output, Service } from "core/Graph";
import type { CalibratedTriple } from "./calibration.js";
import { nodeId } from "@lib/orchestrator/graph-contract.js";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { CAPTURE_RING_DEPTH, compressPipeSpec, frameSpec, raw12pPipeSpec, rawPipeSpec, type RawGeometrySource, type RawPipeSpec } from "./pipe-spec.js";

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

/** The full-depth pipe of each camera, by the name its frames go under: decoded
 *  samples (`raw`) or the packed wire bytes (`raw12p`). All have a burst's ring,
 *  so a capture and a recording can share one; a ring nobody reads is never written. */
export function rawNodes(cameras: Record<string, RawGeometrySource>, kind: "raw" | "raw12p" = "raw", ringDepth = CAPTURE_RING_DEPTH): { nodes: Nodes; pipes: Record<string, RawPipeSpec> } {
  const pipes: Record<string, RawPipeSpec> = {};
  const nodes: Nodes = {};
  for (const [name, camera] of Object.entries(cameras)) {
    const source = nodeId.camera(camera.serial);
    const spec = (kind === "raw" ? rawPipeSpec : raw12pPipeSpec)(camera, `${source}/${kind}`, ringDepth);
    pipes[name] = spec;
    nodes[source] = { kind: "camera", params: { device: camera as unknown as Camera } };
    nodes[spec.id] = { kind, inputs: [source], params: {}, ...outputOf(spec) };
  }
  return { nodes, pipes };
}

/** The zlib compressor of a raw pipe. */
export function compressedNode(source: RawPipeSpec): { node: Node; spec: RawPipeSpec } {
  const spec = compressPipeSpec(source);
  return { spec, node: { kind: "compress", inputs: [source.id], params: {}, ...outputOf(spec) } };
}

/** What a recording of `cameras` declares and taps; `zlib` names the streams it
 *  records compressed. */
export function recordedNodes(cameras: Record<string, RawGeometrySource>, zlib: (name: string) => boolean, kind?: "raw" | "raw12p") {
  const { nodes, pipes } = rawNodes(cameras, kind);
  const streams = Object.fromEntries(Object.entries(pipes).map(([name, raw]) => {
    if (!zlib(name)) return [name, { pipeId: raw.id, spec: raw }];
    const { node, spec } = compressedNode(raw);
    nodes[spec.id] = node;
    return [name, { pipeId: spec.id, spec }];
  }));
  return { nodes, streams };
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

export type CompositeParams = Params<"composite">;

/** Independent gaze angles allow either sign of disparity. */
export const SIGNED_DISPARITY_WINDOW = { numDisparities: 512, minDisparity: -256 };
/** The heatmap's scale, fixed to the matcher's window: a scale per frame would
 *  follow the marker of unmatched pixels, one below the window. */
export const SIGNED_DISPARITY_HEATMAP_RANGE = {
  min: SIGNED_DISPARITY_WINDOW.minDisparity,
  max: SIGNED_DISPARITY_WINDOW.minDisparity + SIGNED_DISPARITY_WINDOW.numDisparities - 1,
};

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

/** A live crop of `source`; each frame carries its own size and origin. */
export const cropNode = (source: string, max: FrameSize, rect: Params<"fovea">["rect"]): Node => ({
  kind: "fovea",
  inputs: [source],
  params: { rect },
  ...outputOf(frameSpec("", rect.width, rect.height, { max })),
});

/** `source` resized by one sizing param, live, up to `max`. */
export const scaleNode = (source: string, max: FrameSize, params: Params<"scale">): Node => ({
  kind: "scale",
  inputs: [source],
  params,
  ...outputOf(frameSpec("", max.width, max.height, { max })),
});

/** A native marker detector on a camera's raw frames, run from JavaScript. */
export const detectService = ({ serial, pixel_format }: Pick<Camera, "serial" | "pixel_format">): Record<string, Service> => ({
  [nodeId.detect(serial)]: {
    kind: "detect",
    output: { kind: "detect" },
    inputs: [{ from: nodeId.camera(serial), port: "frame", type: { kind: "frame", pixelFormat: pixel_format, dtype: "U8" }, lossy: true }],
  },
});

export type TrackerType = "hybrid" | "kcf";

/** The declared pictures of a leased triple: the center without lens distortion
 *  once it is calibrated and, with `foveas`, both foveas warped by the mirror pose
 *  of each frame. `pictures` names the best picture of each camera. */
export function tripleNodes({ leases, undistort }: Pick<CalibratedTriple, "leases"> & Partial<Pick<CalibratedTriple, "undistort">>, foveas = Boolean(undistort)) {
  const { L: { camera: L }, C: { camera: C }, R: { camera: R } } = leases;
  const nodes: Nodes = {
    ...cameraNodes(L), ...cameraNodes(C), ...cameraNodes(R),
    ...(undistort && { [nodeId.undistort(C.serial)]: undistortNode(C, { cal: undistort.calibration }) }),
    ...(foveas && {
      [nodeId.undistort(L.serial)]: undistortNode(L, { homography: true }),
      [nodeId.undistort(R.serial)]: undistortNode(R, { homography: true }),
    }),
  };
  const best = ({ serial }: Sized) => nodes[nodeId.undistort(serial)] ? nodeId.undistort(serial) : nodeId.convert(serial);
  return {
    nodes,
    labels: { [nodeId.camera(L.serial)]: "L", [nodeId.camera(C.serial)]: "C", [nodeId.camera(R.serial)]: "R" },
    pictures: { L: best(L), C: best(C), R: best(R) },
  };
}
