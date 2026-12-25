// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Multi Tracking's stream graph: the triple's pictures, the wide camera's tracker
// and, during a tour, what the visit views read.
// spec: docs/spec/application/multi-fovea.md

import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description, Service } from "@orchestrator/graph";
import { geometryOf } from "@orchestrator/camera-geometry";
import { rawNodes, tripleNodes } from "@orchestrator/graph-nodes";
import type { RawPipeSpec } from "@orchestrator/pipe-spec";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { EYES, type Eye } from "@lib/eyes";

export const trackerNode = ({ leases }: CalibratedTriple): string => nodeId.kcfMulti(leases.C.camera.serial);

const MOTION_TRACK = { kind: "analysis", schema: "motion" } as const;

/** One tracked target on its way to the planner's track: the predictor and what it feeds. */
export function targetServices(key: string): { predictor: string; services: Record<string, Service> } {
  const predictor = nodeId.win("multi-fovea", ...key.split("/"), "imm");
  return {
    predictor,
    services: {
      [predictor]: { kind: "imm", output: MOTION_TRACK },
      [nodeId.controller()]: { inputs: [{ from: predictor, port: `track ${key}`, type: MOTION_TRACK }] },
    },
  };
}

/** A fovea's packed pixels, where the views can decode them; null for its converted picture. */
export function packedView(triple: CalibratedTriple, eye: Eye): RawPipeSpec | null {
  const { camera } = triple.leases[eye];
  if (geometryOf(camera).pixel_format !== "BayerRG12p") return null;
  const spec = rawNodes({ [eye]: camera }, "raw12p").pipes[eye]!;
  return spec.width >= 4 && spec.width % 2 === 0 && spec.height >= 4 ? spec : null;
}

/** `touring` keeps both foveas' pictures coming even while no view reads them. */
export function multiFoveaGraph(triple: CalibratedTriple, touring: boolean): Description {
  const { leases, undistort } = triple;
  const { nodes, labels } = tripleNodes(triple, false);
  if (undistort)
    nodes[trackerNode(triple)] = {
      kind: "multi-track", inputs: [nodeId.camera(leases.C.camera.serial)], params: { cal: undistort.calibration },
    };
  if (!touring) return { nodes, labels };
  const views = EYES.map((eye) => {
    const { camera } = leases[eye];
    const packed = packedView(triple, eye);
    if (packed) Object.assign(nodes, rawNodes({ [eye]: camera }, "raw12p").nodes);
    return packed?.id ?? nodeId.convert(camera.serial);
  });
  return { nodes, labels, holds: views.map((pipe) => ({ pipe })) };
}
