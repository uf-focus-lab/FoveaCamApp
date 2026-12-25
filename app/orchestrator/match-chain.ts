// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The fovea-into-wide match-vergence chain that Disparity Scope and MirrorLink both
// declare: the strip scaled to the needles' pixel scale, one needle per raw fovea,
// and the two template-match workers that read them.
// spec: docs/spec/application/disparity-scope.md#topology

import { EYES, type Eye } from "@lib/eyes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { Size } from "core/Geometry";
import type { CalibratedTriple } from "./calibration";
import type { Hold, OwnedGraph, Service } from "./graph";
import type { GraphWiring } from "./graph-topology";
import type { CameraLease } from "./registry";
import { createScalePipe, type ScaleHandle, type ScalePipeSeam } from "./scale-pipe";
import { scaleNode, sizeOf, type Nodes } from "./graph-nodes";

export interface MatchChain {
  /** The app whose workers these are. */
  app: string;
  /** The pipe the strip is cut from the wide picture on. */
  strip: string;
  /** The name of the needles' nodes. */
  needle: string;
}

/** One px-per-wide-px scale for both sides of the match. */
export interface MatchScales {
  ratio: number;
  dsize: Size;
}

const needlePipe = ({ needle }: MatchChain, { leases }: Pick<CalibratedTriple, "leases">, eye: Eye): string =>
  nodeId.scale(nodeId.convert(leases[eye].camera.serial), needle);

/** The per-eye template-match node ids under `app`'s window. */
export function matchNodeIds(app: string): Record<Eye, string> {
  return { L: nodeId.win(app, "match", "L"), R: nodeId.win(app, "match", "R") };
}

/** The strip may grow to twice the wide frame. A needle comes from its RAW
 *  convert pipe: a homography-warped fovea is already demagnified once
 *  (spec §needle-geometry). */
export function matchNodes(chain: MatchChain, triple: Pick<CalibratedTriple, "leases">, wide: Size, { ratio, dsize }: MatchScales) {
  const ids = matchNodeIds(chain.app);
  const haystack = nodeId.scale(chain.strip, "match");
  const nodes: Nodes = { [haystack]: scaleNode(chain.strip, { width: wide.width * 2, height: wide.height * 2 }, { ratio }) };
  const services: Record<string, Service> = {};
  const holds: Hold[] = [];
  for (const eye of EYES) {
    const { camera } = triple.leases[eye];
    const needle = needlePipe(chain, triple, eye);
    nodes[needle] = scaleNode(nodeId.convert(camera.serial), sizeOf(camera), { dsize });
    services[ids[eye]] = { kind: "template-match", transport: "worker", output: { kind: "analysis", schema: "template-match" } };
    holds.push({ pipe: needle, maxHz: Infinity, by: ids[eye], port: "needle" }, { pipe: haystack, maxHz: Infinity, by: ids[eye], port: "haystack" });
  }
  return { nodes, services, holds };
}

/** Retunes a running chain. */
export function setMatchScales(graph: OwnedGraph, chain: MatchChain, triple: Pick<CalibratedTriple, "leases">, { ratio, dsize }: MatchScales): void {
  graph.setParams<"scale">(nodeId.scale(chain.strip, "match"), { ratio });
  for (const eye of EYES) graph.setParams<"scale">(needlePipe(chain, triple, eye), { dsize });
}

// Until MirrorLink declares its graph.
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
