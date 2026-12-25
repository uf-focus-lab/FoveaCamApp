// No JavaScript between a sensor sample and the mirror command or recorded frame it
// causes: every app's declared graph, without hardware.
// spec: docs/spec/orchestration/stream-graph.md#control-paths

import { beforeEach, expect, it } from "vitest";
import type { Camera } from "core/Aravis";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { applyGraph, graphReport, memoryGraph, setGraph } from "@orchestrator/graph";
import { jsControlEdges } from "@orchestrator/control-path";
import { recordedNodes } from "@orchestrator/graph-nodes";
import { createPidNode } from "@orchestrator/pid-node";
import { recorderServices } from "@orchestrator/recorder-node";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { splitTrackingGraph } from "@modules/split-tracking/graph";
import { multiFoveaGraph } from "@modules/multi-fovea/graph";
import * as Scope from "@modules/disparity-scope/graph";
import * as Link from "@modules/mirror-link/graph";

const camera = (serial: string) => ({ serial, pixel_format: "BayerRG12p", getFeatureInt: (name: string) => (name === "Width" ? 1440 : 1080) }) as unknown as Camera;
const triple = {
  leases: { L: { camera: camera("L") }, C: { camera: camera("C") }, R: { camera: camera("R") } },
  undistort: { calibration: {} },
} as unknown as CalibratedTriple;
const rect = { x: 0, y: 0, width: 100, height: 100 };
const scales = { ratio: 1, dsize: { width: 50, height: 50 } };

const controller = () => applyGraph(nodeId.controller(), { services: { [nodeId.controller()]: { kind: "controller", inputs: [] } } });
const pid = (id: string, from: string[], port: string) => createPidNode({
  id, kind: "pid", inputs: from.map((from, i) => ({ from, port: String(i) })), outputs: [{ to: nodeId.controller(), port }], controllers: {},
});

const APPS: Record<string, () => void> = {
  "split-tracking": () => applyGraph("app", splitTrackingGraph(triple, "hybrid")),
  "multi-fovea": () => applyGraph("app", multiFoveaGraph(triple, true)),
  "disparity-scope": () => {
    applyGraph("app", Scope.disparityScopeGraph(triple, { strip: rect, tile: rect, scales }, "hybrid"));
    pid(Scope.PID_NODE, [Scope.MATCH.L, Scope.MATCH.R, Scope.trackerNode(triple)], "pid");
  },
  "mirror-link": () => {
    applyGraph("app", Link.mirrorLinkGraph(triple, { rectified: new Set(), scan: {}, vergence: { strip: rect, scales }, readers: new Map() }));
    pid(Link.PID_NODE, [Link.MATCH.L, Link.MATCH.R], "mirror-link");
  },
  "marker servo": () => {
    pid(nodeId.win("calibrate-extrinsic", "pid", "left"), [nodeId.detect("L")], "left");
  },
  recorder: () => {
    const { nodes, streams } = recordedNodes({ left: camera("L"), center: camera("C"), right: camera("R") }, (name) => name === "left", "raw12p");
    applyGraph("streams", { nodes });
    applyGraph("recorder/app", {
      services: recorderServices("recorder/app"),
      holds: Object.entries(streams).map(([port, { pipeId }]) => ({ pipe: pipeId, by: "recorder/app", port })),
    });
  },
};

/** What still passes through JavaScript. Only ever gets shorter. */
const CONTROL_EDGE_DEBT: Record<string, string[]> = {
  "split-tracking": [
    "camera/L/undistort/kcf -> win/split-tracking/servo/L",
    "camera/R/undistort/kcf -> win/split-tracking/servo/R",
    "win/split-tracking/servo/L -> controller",
    "win/split-tracking/servo/R -> controller",
  ],
  "disparity-scope": [
    "camera/C/undistort/kcf -> win/disparity-scope/pid",
    "win/disparity-scope/match/L -> win/disparity-scope/pid",
    "win/disparity-scope/match/R -> win/disparity-scope/pid",
    "win/disparity-scope/pid -> controller",
    "win/disparity-scope/pid -> win/disparity-scope/imm/L",
    "win/disparity-scope/pid -> win/disparity-scope/imm/R",
  ],
  "mirror-link": [
    "win/mirror-link/match/L -> win/mirror-link/pid",
    "win/mirror-link/match/R -> win/mirror-link/pid",
    "win/mirror-link/pid -> controller",
  ],
  "marker servo": [
    "camera/L/detect -> win/calibrate-extrinsic/pid/left",
    "win/calibrate-extrinsic/pid/left -> controller",
  ],
};

beforeEach(() => {
  setGraph(memoryGraph());
  controller();
});

it.each(Object.keys(APPS))("%s has only the JavaScript edges on the list", (app) => {
  APPS[app]!();
  expect(jsControlEdges(graphReport())).toEqual(CONTROL_EDGE_DEBT[app] ?? []);
});
