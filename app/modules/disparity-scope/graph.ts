// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Disparity Scope's stream graph: the triple's pictures, the strip and tile cut
// around the target, the match chain, the object tracker, the vergence that puts both
// eyes on the target, and the foveas' disparity. Nodes nobody reads stay parked.
// spec: docs/spec/application/disparity-scope.md#topology

import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description, Node } from "@orchestrator/graph";
import { cropNode, sizeOf, stereoNode, tripleNodes, type TrackerType } from "@orchestrator/graph-nodes";
import { matchNodeIds, matchNodes, type MatchChain, type MatchScales } from "@orchestrator/match-chain";
import { SIGNED_DISPARITY_WINDOW } from "@lib/vergence/disparity-window";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { EYES, type Eye } from "@lib/eyes";

const APP = "disparity-scope";
export const VERGENCE = nodeId.win(APP, "vergence");
export const MATCH = matchNodeIds(APP);
/** Feeds the eye's track in the planner. */
export const MIRROR: Record<Eye, string> = { L: nodeId.win(APP, "mirror", "L"), R: nodeId.win(APP, "mirror", "R") };
const STEREO = nodeId.stereo("scope");

export type VergenceParams = Extract<Node, { kind: "vergence" }>["params"];
export type CropParams = Extract<Node, { kind: "fovea" }>["params"];

type Triple = Pick<CalibratedTriple, "leases" | "undistort">;
const serialC = ({ leases }: Triple): string => leases.C.camera.serial;
export const stripPipe = (triple: Triple): string => nodeId.slice(serialC(triple), "scope-strip");
export const tilePipe = (triple: Triple): string => nodeId.slice(serialC(triple), "scope-tile");
export const trackerNode = (triple: Triple): string => nodeId.undistortKcf(serialC(triple));
export const chainOf = (triple: Triple): MatchChain => ({ app: APP, strip: stripPipe(triple), needle: "scope-needle" });

/** What the session steers. */
export interface ScopeAim {
  strip: CropParams;
  tile: CropParams;
  scales: MatchScales;
  /** Someone looks at the match scores. */
  heatmap?: boolean;
  vergence: VergenceParams;
}

/** The wide picture everything is cut from. Uncalibrated, it is the converted
 *  one and the control law holds. */
export const widePipe = (triple: Triple): string => tripleNodes(triple, true).pictures.C;

/** Without a `tracker` the target is the operator's. */
export function disparityScopeGraph(triple: Triple, aim: ScopeAim, tracker: TrackerType | null): Description {
  const { nodes, labels, pictures } = tripleNodes(triple, true);
  const [wide, fovea] = [sizeOf(triple.leases.C.camera), sizeOf(triple.leases.L.camera)];
  const match = matchNodes(chainOf(triple), triple, wide, aim.scales, aim.heatmap);
  const kcf = trackerNode(triple);
  return {
    nodes: {
      ...nodes,
      [stripPipe(triple)]: cropNode(pictures.C, wide, aim.strip, tracker && kcf),
      [tilePipe(triple)]: cropNode(pictures.C, wide, aim.tile, tracker && kcf),
      ...match,
      ...(tracker && { [kcf]: { kind: tracker, inputs: [pictures.C] } }),
      [VERGENCE]: { kind: "vergence", inputs: tracker ? [MATCH.L, MATCH.R, kcf] : [MATCH.L, MATCH.R], params: aim.vergence },
      ...Object.fromEntries(EYES.map((eye) => [MIRROR[eye], { kind: "mirror-out", inputs: [VERGENCE], params: { eye } } as Node])),
      // Foveated gaze makes disparity signed, so the search window is symmetric.
      [STEREO]: stereoNode(pictures.L, pictures.R, fovea, SIGNED_DISPARITY_WINDOW),
    },
    labels,
  };
}
