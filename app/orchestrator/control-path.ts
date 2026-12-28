// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The rule "no JavaScript between a sensor sample and the mirror command or recorded
// frame it causes", checked on a report of the running or declared graph.
// spec: docs/spec/orchestration/stream-graph.md#control-paths

import type { Row } from "core/Graph";
import type { TapUse } from "./graph.js";

/** What moves a mirror or writes a recording. */
const SINKS = new Set(["mirror-out", "controller", "recorder"]);

/** The inputs between a source and a sink that go through JavaScript, as `from -> to`. */
export function jsControlEdges(rows: readonly Row[]): string[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const found = new Set<string>(), seen = new Set<string>();
  const walk = (row: Row): void => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    for (const { from, transport } of row.inputs) {
      if (transport === "js") found.add(`${from} -> ${row.id}`);
      const source = byId.get(from);
      if (source) walk(source);
    }
  };
  for (const row of rows) if (SINKS.has(row.kind)) walk(row);
  return [...found].sort();
}

/** How JavaScript gets at samples: a graph tap, a worker that is given frames, a
 *  stream it iterates, or a window that sends what it saw in an `observe…` command. */
export type JsReader = "tap" | "worker" | "iterate" | "observe";
/** What for; `control`: a mirror or a recording depends on it, which takes an entry
 *  in {@link CONTROL_DEBT}. */
export type ReaderUse = TapUse | "file";

/** Every file whose JavaScript reads samples or results, with one use per call that reads. */
export const JS_READERS: Record<string, Partial<Record<JsReader, readonly ReaderUse[]>>> = {
  "modules/calibrate-distortion/session.ts": { tap: ["telemetry"] },
  "modules/calibrate-drift/tile-matcher.ts": { worker: ["solver"] },
  "modules/calibrate-dynamics/frame-workers.ts": { worker: ["solver", "solver"] },
  "modules/calibrate-dynamics/recording.ts": { iterate: ["file", "file"] },
  "modules/calibrate-dynamics/source.ts": { worker: ["file"] },
  "modules/calibrate-intrinsic/session.ts": { worker: ["solver"] },
  "modules/calibrate-rig/detector-feed.ts": { iterate: ["solver"] },
  "modules/calibrate-rig/rig-solver.ts": { worker: ["solver"] },
  "modules/disparity-scope/session.ts": { tap: ["control", "display"] },
  "modules/mirror-link/decoders.ts": { worker: ["display"] },
  "modules/mirror-link/scan-lock.ts": { worker: ["control"] },
  "modules/mirror-link/session.ts": { tap: ["control"] },
  "modules/multi-fovea/auto-detection.ts": { worker: ["control"] },
  "modules/multi-fovea/RollingPanel.vue": { observe: ["control", "control"] },
  "modules/multi-fovea/session.ts": { iterate: ["control"] },
  "modules/multi-fovea/stereo-adjust.ts": { worker: ["control"], observe: ["control", "control", "control"] },
  "modules/multi-fovea/target-frames.ts": { observe: ["control"] },
  "modules/split-tracking/session.ts": { tap: ["display"] },
  "orchestrator/capture-node.ts": { worker: ["file"] },
  "orchestrator/marker-servo.ts": { tap: ["telemetry"] },
  "orchestrator/pixel-pump.ts": { worker: ["display"] },
};

/** What JavaScript still decides between a sample and a mirror: `file` has the
 *  reader or the command, `call` is where it happens. Only ever gets shorter. */
export const CONTROL_DEBT: readonly { app: string; edge: string; file: string; call: string; stays: string }[] = [
  {
    app: "disparity-scope", edge: "vergence -> the convergence window -> vergence",
    file: "modules/disparity-scope/session.ts", call: "convergence.restart(); // a drag is activity",
    stays: "until the node counts its own Timeout: a pair that still converges restarts it, and past it the loop holds",
  },
  {
    app: "mirror-link", edge: "vergence -> the operator's pose -> centre of the next scan",
    file: "modules/mirror-link/session.ts", call: "tap<VergenceResult>(VERGENCE, \"control\", read)",
    stays: "for good: a scan starts where the operator sees the eyes, once per start",
  },
  {
    app: "mirror-link", edge: "snake-phase worker -> optical lock -> scan",
    file: "modules/mirror-link/scan-lock.ts", call: "loop.observe(",
    stays: "until the phase detector is a node; it replays the scan at most once per settled period",
  },
  {
    app: "multi-fovea", edge: "multi-tracker -> estimates -> tour",
    file: "modules/multi-fovea/session.ts", call: "onTrackBatch(",
    stays: "until the planner orders visits itself; the eyes follow each object natively, JavaScript replans the order",
  },
  {
    app: "multi-fovea", edge: "stereo match in the window -> vergence -> tour",
    file: "modules/multi-fovea/stereo-adjust.ts", call: '"observeStereo"',
    stays: "until a visit's match is a `template-match` node; it corrects later visits, never the one flown",
  },
  {
    app: "multi-fovea", edge: "strip axis in the window -> scan direction -> tour",
    file: "modules/multi-fovea/RollingPanel.vue", call: '"observeFixedStripAxis"',
    stays: "until the strip detector is a node",
  },
  {
    app: "multi-fovea", edge: "brightness in the window -> gain -> tour",
    file: "modules/multi-fovea/target-frames.ts", call: '"observeGain"',
    stays: "until brightness is measured natively; it sets the gain of later exposures, no angle",
  },
  {
    app: "multi-fovea", edge: "LED detector in the window -> new targets -> tour",
    file: "modules/multi-fovea/auto-detection.ts", call: "onDetections(",
    stays: "for good: it picks objects, as a click does",
  },
];
