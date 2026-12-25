// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Disparity Scope's stream graph: the triple's pictures, the strip and tile cut
// around the target, the match chain, the object tracker and the center tile's
// stereo views. Nodes nobody reads stay parked.
// spec: docs/spec/application/disparity-scope.md#topology

import type { Rect } from "core/Geometry";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { CompositeParams } from "@orchestrator/composite-pipe";
import type { Description } from "@orchestrator/graph";
import { compositeNode, cropNode, heatmapNode, sizeOf, stereoNode, tripleNodes, type TrackerType } from "@orchestrator/graph-nodes";
import { matchNodeIds, matchNodes, type MatchChain, type MatchScales } from "@orchestrator/match-chain";
import { SIGNED_DISPARITY_HEATMAP_RANGE, SIGNED_DISPARITY_WINDOW } from "@orchestrator/stereo-pipe";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { Eye } from "@lib/eyes";

const APP = "disparity-scope";
export const PID_NODE = nodeId.win(APP, "pid");
export const MATCH = matchNodeIds(APP);
export const IMM: Record<Eye, string> = { L: nodeId.win(APP, "imm", "L"), R: nodeId.win(APP, "imm", "R") };
export const COMPOSITE = nodeId.stereo("composite");
const STEREO = nodeId.stereo("scope");
const MOTION = { kind: "analysis", schema: "motion" } as const;

type Triple = Pick<CalibratedTriple, "leases" | "undistort">;
const serialC = ({ leases }: Triple): string => leases.C.camera.serial;
export const stripPipe = (triple: Triple): string => nodeId.slice(serialC(triple), "scope-strip");
export const tilePipe = (triple: Triple): string => nodeId.slice(serialC(triple), "scope-tile");
export const trackerNode = (triple: Triple): string => nodeId.undistortKcf(serialC(triple));
export const chainOf = (triple: Triple): MatchChain => ({ app: APP, strip: stripPipe(triple), needle: "scope-needle" });

/** What the session steers. */
export interface ScopeAim {
  strip: Rect;
  tile: Rect;
  scales: MatchScales;
  composite: CompositeParams;
}

/** The wide picture everything is cut from. Uncalibrated, it is the converted
 *  one and the control law holds. */
export const widePipe = (triple: Triple): string => tripleNodes(triple, true).pictures.C;

/** Without a `tracker` nothing tracks; an iteration ends with its node. */
export function disparityScopeGraph(triple: Triple, aim: ScopeAim, tracker: TrackerType | null): Description {
  const { nodes, labels, pictures } = tripleNodes(triple, true);
  const [wide, fovea] = [sizeOf(triple.leases.C.camera), sizeOf(triple.leases.L.camera)];
  const match = matchNodes(chainOf(triple), triple, wide, aim.scales);
  const kcf = trackerNode(triple);
  return {
    nodes: {
      ...nodes,
      [stripPipe(triple)]: cropNode(pictures.C, wide, aim.strip),
      [tilePipe(triple)]: cropNode(pictures.C, wide, aim.tile),
      ...match.nodes,
      ...(tracker && { [kcf]: { kind: tracker, inputs: [pictures.C] } }),
      // Foveated gaze makes disparity signed, so the search window is symmetric and
      // the colors are pinned to it: automatic bounds would lock onto the marker of
      // unmatched pixels.
      [STEREO]: stereoNode(pictures.L, pictures.R, fovea, SIGNED_DISPARITY_WINDOW),
      [nodeId.heatmap(STEREO, "view")]: heatmapNode(STEREO, fovea, SIGNED_DISPARITY_HEATMAP_RANGE),
      [COMPOSITE]: compositeNode(pictures.L, pictures.R, fovea, aim.composite),
    },
    services: {
      ...match.services,
      ...Object.fromEntries((["L", "R"] as const).map((eye) => [IMM[eye], {
        kind: "imm", output: MOTION, inputs: [{ from: PID_NODE, port: "pid", type: { kind: "analysis" as const, schema: "pid" } }],
      }])),
      [nodeId.controller()]: {
        inputs: (["L", "R"] as const).map((eye) => ({ from: IMM[eye], port: `track ${eye}`, type: MOTION })),
      },
    },
    holds: match.holds,
    labels,
  };
}
