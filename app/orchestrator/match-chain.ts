// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The nodes of the fovea-into-wide match-vergence chain that Disparity Scope
// and MirrorLink both compose: the strip scaled to the needles' pixel scale,
// one needle scaler per raw fovea, and the two template-match workers' graph
// rows. Each session keeps its own lifetime and teardown order.
// spec: docs/spec/application/disparity-scope.md#topology

import { EYES, type Eye } from "@lib/eyes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { Size } from "core/Geometry";
import type { GraphWiring } from "./graph-topology";
import type { CameraLease } from "./registry";
import { createScalePipe, type ScaleHandle, type ScalePipeSeam } from "./scale-pipe";

/** The per-eye template-match node ids under `app`'s window. */
export function matchNodeIds(app: string): Record<Eye, string> {
  return { L: nodeId.win(app, "match", "L"), R: nodeId.win(app, "match", "R") };
}

/** The sliced strip scaled by `ratio`; its footprint may reach twice the wide frame. */
export function createStripScale(seam: ScalePipeSeam, stripPipeId: string, wide: Size, ratio: number): ScaleHandle {
  return createScalePipe(seam, stripPipeId, nodeId.scale(stripPipeId, "match"), {
    params: { ratio },
    maxWidth: wide.width * 2,
    maxHeight: wide.height * 2,
  });
}

/** The fovea's needle scaled to `dsize`, from its RAW convert pipe: a
 *  homography-warped fovea is already demagnified once (spec §needle-geometry). */
export function createNeedleScale(seam: ScalePipeSeam, camera: CameraLease["camera"], name: string,
                                  dsize: Size): ScaleHandle {
  const source = nodeId.convert(camera.serial);
  return createScalePipe(seam, source, nodeId.scale(source, name), {
    params: { dsize },
    maxWidth: camera.getFeatureInt("Width"),
    maxHeight: camera.getFeatureInt("Height"),
  });
}

const RGBA = { kind: "frame", pixelFormat: "RGBA8", dtype: "U8" } as const;
const MATCH = { kind: "analysis", schema: "template-match" } as const;

/** The match workers' graph rows: each eye's needle and the shared strip feed its worker. */
export function matchWiring(ids: Record<Eye, string>, owner: string, needles: Record<Eye, string>,
                            strip: string): Pick<GraphWiring, "nodes" | "edges"> {
  return {
    nodes: EYES.map(eye => ({ id: ids[eye], kind: "template-match", owner, output: MATCH, transport: "worker" as const })),
    edges: EYES.flatMap(eye => [
      { from: needles[eye], to: ids[eye], port: "needle", type: RGBA },
      { from: strip, to: ids[eye], port: "haystack", type: RGBA },
    ]),
  };
}
