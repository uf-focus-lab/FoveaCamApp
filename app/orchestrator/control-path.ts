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

/** Who reads results in JavaScript, and what for. A new reader belongs here only when
 *  nothing it computes from a sample moves a mirror or enters a recording. */
export const JS_READERS: Record<string, readonly TapUse[]> = {
  "modules/calibrate-distortion/session.ts": ["telemetry"],
  "orchestrator/marker-servo.ts": ["telemetry"],
  "modules/disparity-scope/session.ts": ["display"],
  "modules/mirror-link/session.ts": ["display"],
  "modules/split-tracking/session.ts": ["display"],
};
