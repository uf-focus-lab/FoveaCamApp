// No JavaScript between a sensor sample and the mirror command or recorded frame it
// causes: every app's declared graph, without hardware.
// spec: docs/spec/orchestration/stream-graph.md#control-paths

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import type { Camera } from "core/Aravis";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { applyGraph, graphReport, memoryGraph, setGraph } from "@orchestrator/graph";
import { JS_READERS, jsControlEdges } from "@orchestrator/control-path";
import { markerNodes, recordedNodes } from "@orchestrator/graph-nodes";
import { markerAimNodes, markerServoGraph } from "@orchestrator/marker-servo";
import { recorderServices } from "@orchestrator/recorder-node";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { splitTrackingGraph } from "@modules/split-tracking/graph";
import { multiFoveaGraph, targetServices, trackerNode } from "@modules/multi-fovea/graph";
import * as Scope from "@modules/disparity-scope/graph";
import * as Link from "@modules/mirror-link/graph";

const camera = (serial: string) => ({ serial, pixel_format: "BayerRG12p", getFeatureInt: (name: string) => (name === "Width" ? 1440 : 1080) }) as unknown as Camera;
const cameras = { L: camera("L"), C: camera("C"), R: camera("R") };
const triple = {
  leases: { L: { camera: camera("L") }, C: { camera: camera("C") }, R: { camera: camera("R") } },
  undistort: { calibration: {} },
} as unknown as CalibratedTriple;
const rect = { x: 0, y: 0, width: 100, height: 100 };
const scales = { ratio: 1, dsize: { width: 50, height: 50 } };

const controller = () => applyGraph(nodeId.controller(), { services: { [nodeId.controller()]: { kind: "controller", inputs: [] } } });
const dof = { pan: 1, verge: 1, v_shift: 1 };
const vergence = { scale: 1, baselineMm: 200, gains: dof, limits: dof, sensitivity: 1, minScore: 0 };
const servo = { gains: { kp: 1, ki: 0, kd: 0 }, goal: { x: 0, y: 0 } };

const APPS: Record<string, () => void> = {
  "split-tracking": () => applyGraph("app", splitTrackingGraph(triple, "hybrid", { L: servo, R: servo })),
  "multi-fovea": () => {
    applyGraph("app", multiFoveaGraph(triple, true));
    const { predictor, services } = targetServices("1/1");
    // The session pipes the tracker's output into the predictor; a link draws its own edge.
    const linked = { ...services[predictor], inputs: [{ from: trackerNode(triple), port: "measure_in", type: { kind: "analysis" as const, schema: "track" } }] };
    applyGraph("target", { services: { ...services, [predictor]: linked } });
  },
  "disparity-scope": () => {
    applyGraph("app", Scope.disparityScopeGraph(triple, { strip: rect, tile: rect, scales, vergence }, "hybrid"));
  },
  "mirror-link": () => {
    applyGraph("app", Link.mirrorLinkGraph(triple, { rectified: new Set(), scan: {}, vergence: { strip: rect, scales, params: vergence }, readers: new Map() }));
  },
  "marker servo": () => {
    const { cal, ...at } = { cal: {} as never, id: 1, kp: 1 };
    applyGraph("app", markerServoGraph("cal", cameras, { L: at, R: { ...at, space: "angles", wide: { cal, id: 2 } } }));
  },
  "calibrate-distortion": () =>
    applyGraph("app", { nodes: { ...markerNodes(cameras), ...markerAimNodes("cal", cameras.C, { cal: {} as never, id: 1 }).nodes } }),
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
const CONTROL_EDGE_DEBT: Record<string, string[]> = {};

beforeEach(() => {
  setGraph(memoryGraph());
  controller();
});

it.each(Object.keys(APPS))("%s has only the JavaScript edges on the list", (app) => {
  APPS[app]!();
  expect(jsControlEdges(graphReport())).toEqual(CONTROL_EDGE_DEBT[app] ?? []);
});

it("only the listed files read results in JavaScript", () => {
  const app = join(__dirname, "..");
  const found: Record<string, string[]> = {};
  for (const dir of ["modules", "orchestrator"])
    for (const file of readdirSync(join(app, dir), { recursive: true, encoding: "utf8" }))
      if (file.endsWith(".ts")) {
        const uses = [...readFileSync(join(app, dir, file), "utf8").matchAll(/\.tap(?:<[^(]*>)?\([^;]*?"(display|telemetry|solver)"/g)];
        if (uses.length) found[`${dir}/${file}`] = [...new Set(uses.map(([, use]) => use!))].sort();
      }
  expect(found).toEqual(JS_READERS);
});
