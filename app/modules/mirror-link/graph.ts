// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// MirrorLink's stream graph: the triple's pictures, both foveas' raw pipes, what a
// scan adds to each fovea, the vergence loop's match chain, and the workers that
// read any of it. spec: docs/spec/application/mirror-link.md#views

import type { Rect } from "core/Geometry";
import { EYES, type Eye } from "@lib/eyes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description, Hold, Node, Service } from "@orchestrator/graph";
import { cameraPipeSpec, cropNode, outputOf, rawNodes, sizeOf, tripleNodes, undistortNode } from "@orchestrator/graph-nodes";
import { matchNodeIds, matchNodes, type MatchChain, type MatchScales } from "@orchestrator/match-chain";

const APP = "mirror-link";
export const PID_NODE = nodeId.win(APP, "pid");
export const MATCH = matchNodeIds(APP);

type Triple = Pick<CalibratedTriple, "leases" | "undistort">;
export const stripPipe = ({ leases }: Triple): string => nodeId.slice(leases.C.camera.serial, "vergence-strip");
export const chainOf = (triple: Triple): MatchChain => ({ app: APP, strip: stripPipe(triple), needle: "vergence-needle" });
export const widePipe = (triple: Triple): string => tripleNodes(triple, false).pictures.C;

/** The view a scan adds to one fovea: its alternating exposures subtracted, or
 *  its raster batches stacked. */
export type ScanNode = Pick<Extract<Node, { kind: "alternating" }>, "kind" | "params"> | Pick<Extract<Node, { kind: "raster-stack" }>, "kind" | "params">;

/** A worker on one eye's pipe. */
export interface EyeReader {
  kind: string;
  eye: Eye;
  pipe: string;
}

/** What runs beside the triple's pictures. */
export interface LinkGraph {
  /** The foveas warped by the scan center's pose. */
  rectified: ReadonlySet<Eye>;
  scan: Partial<Record<Eye, { pipeId: string; node: ScanNode }>>;
  /** Null while the vergence loop is off. */
  vergence: { strip: Rect; scales: MatchScales } | null;
  readers: ReadonlyMap<string, EyeReader>;
}

/** The fovea picture views, scan nodes and decoders read. */
export const foveaPipe = ({ leases }: Triple, rectified: ReadonlySet<Eye>, eye: Eye): string => {
  const { serial } = leases[eye].camera;
  return rectified.has(eye) ? nodeId.undistort(serial) : nodeId.convert(serial);
};

export function mirrorLinkGraph(triple: Triple, { rectified, scan, vergence, readers }: LinkGraph): Description {
  const { leases } = triple, { nodes, labels, pictures } = tripleNodes(triple, false);
  // A shot then allocates no ring on the loop that carries the scan.
  Object.assign(nodes, rawNodes({ L: leases.L.camera, R: leases.R.camera }).nodes);
  for (const eye of EYES) {
    const { camera } = leases[eye], added = scan[eye];
    if (rectified.has(eye)) nodes[nodeId.undistort(camera.serial)] = undistortNode(camera, { homography: true });
    if (added)
      nodes[added.pipeId] = { ...added.node, inputs: [foveaPipe(triple, rectified, eye)], ...outputOf(cameraPipeSpec(camera)) } as Node;
  }
  const services: Record<string, Service> = {}, holds: Hold[] = [];
  if (vergence) {
    const wide = sizeOf(leases.C.camera), match = matchNodes(chainOf(triple), triple, wide, vergence.scales);
    Object.assign(nodes, { [stripPipe(triple)]: cropNode(pictures.C, wide, vergence.strip) }, match.nodes);
    Object.assign(services, match.services);
    holds.push(...match.holds);
  }
  for (const [id, { kind, eye, pipe }] of readers) {
    services[id] = { kind, transport: "worker", output: { kind: "analysis", schema: kind } };
    holds.push({ pipe, maxHz: Infinity, by: id, port: eye });
  }
  return { nodes, services, holds, labels };
}
