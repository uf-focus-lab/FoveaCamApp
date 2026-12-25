// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The seams of the `*-pipe.ts` wrappers over `Graph.apply`: a brick a session
// attaches is one owner, named by its pipe id, that declares one node.
// spec: docs/spec/orchestration/stream-graph.md#wrappers

import type { Camera } from "core/Aravis";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import type { AlternatingPipeSeam } from "./alternating-pipe.js";
import type { CompositePipeSeam } from "./composite-pipe.js";
import type { CompressPipeSeam } from "./compress-pipe.js";
import { applyGraph, type Description, type Node } from "./graph.js";
import { outputOf } from "./graph-nodes.js";
import type { HeatmapPipeSeam } from "./heatmap-pipe.js";
import type { RasterStackPipeSeam } from "./raster-stack-pipe.js";
import type { RawPipeSeam } from "./raw-pipe.js";
import type { RegistryPipeSeam } from "./registry.js";
import type { ScalePipeSeam } from "./scale-pipe.js";
import type { SlicePipeSeam } from "./slice-pipe.js";
import type { StereoPipeSeam } from "./stereo-pipe.js";
import type { UndistortPipeSeam } from "./undistort-pipe.js";

/** One result node held by its id, for a session that does not declare its graph yet. */
export const declareNode = (id: string, node: Node): void => void applyGraph(id, { nodes: { [id]: node } });
export const dropNode = (id: string | null): void => void (id && applyGraph(id, {}));

export function graphSeams() {
  const specs = new Map<string, PipeSpec>();
  const nodes = new Map<string, NonNullable<Description["nodes"]>>();

  function apply(id: string, declared: NonNullable<Description["nodes"]>): number {
    const applied = applyGraph(id, { nodes: declared });
    nodes.set(id, declared);
    return applied[id]!.epoch;
  }
  function attach(kind: Node["kind"], id: string, inputs: string[], params: object = {}, camera?: Camera): void {
    const spec = specs.get(id);
    if (!spec) throw new Error(`pipe ${id} is not advertised`);
    apply(id, {
      [id]: { kind, inputs, params, ...outputOf(spec) } as unknown as Node,
      ...(camera ? { [`camera/${camera.serial}`]: { kind: "camera", params: { device: camera } } } : {}),
    });
  }
  /** `merge` keeps the params a partial update leaves out. */
  function retune(id: string, params: object, merge = false): void {
    const declared = nodes.get(id);
    const node = declared?.[id];
    if (node) apply(id, { ...declared, [id]: { ...node, params: merge ? { ...node.params, ...params } : params } as Node });
  }
  const detach = (id: string): void => {
    if (nodes.delete(id)) applyGraph(id, {});
  };
  const pipes = {
    advertise: (spec: PipeSpec): number => {
      specs.set(spec.id, spec);
      return 0;
    },
    unadvertise: (id: string): void => {
      detach(id);
      specs.delete(id);
    },
    detach,
  };
  const fromCamera = (kind: "convert" | "raw" | "raw12p", camera: Camera, id: string) =>
    attach(kind, id, [`camera/${camera.serial}`], {}, camera);

  return {
    registry: { ...pipes, attach: (camera, id) => fromCamera("convert", camera, id) } satisfies RegistryPipeSeam,
    raw: {
      ...pipes,
      attach: (kind, camera, id) => fromCamera(kind, camera as Camera, id),
      detach: (_, id) => detach(id),
    } satisfies RawPipeSeam,
    undistort: { ...pipes, attach: (source, id, params) => attach("undistort", id, [source], params) } satisfies UndistortPipeSeam,
    slice: {
      ...pipes,
      attach: (source, id, params) => attach("fovea", id, [source], params),
      steer: (id, rect) => retune(id, { rect }),
    } satisfies SlicePipeSeam,
    scale: {
      ...pipes,
      attach: (source, id, params) => attach("scale", id, [source], params),
      retune,
    } satisfies ScalePipeSeam,
    compress: { ...pipes, attach: (source, id, params) => attach("compress", id, [source], params) } satisfies CompressPipeSeam,
    stereo: {
      ...pipes,
      attach: (left, right, id, params) => attach("stereo", id, [left, right], params),
      retune: (id, params) => retune(id, params, true),
    } satisfies StereoPipeSeam,
    heatmap: {
      ...pipes,
      attach: (source, id, params) => attach("heatmap", id, [source], params),
      retune,
    } satisfies HeatmapPipeSeam,
    composite: {
      ...pipes,
      attach: (left, right, id, params) => attach("composite", id, [left, right], params),
      retune: (id, params) => retune(id, params, true),
    } satisfies CompositePipeSeam,
    alternating: {
      ...pipes,
      attach: (source, id, periodNs) => attach("alternating", id, [source], { periodNs }),
    } satisfies AlternatingPipeSeam,
    rasterStack: { ...pipes, attach: (source, id, params) => attach("raster-stack", id, [source], params) } satisfies RasterStackPipeSeam,
  };
}
