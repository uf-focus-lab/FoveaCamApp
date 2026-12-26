// The session's side of the marker servo: what it declares, sets and hears. The law
// itself is test/motion-units.cpp's.
// spec: docs/spec/application/calibration.md#marker-servo

import { beforeEach, expect, it, vi } from "vitest";
import type { Camera } from "core/Aravis";
import { graphReport, setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { onReport } from "@orchestrator/diagnostics";
import { startMarkerServo, type MarkerServoOptions, type MarkerServoResult } from "@orchestrator/marker-servo";

const camera = (serial: string) => ({ serial }) as Camera;
let graph: ReturnType<typeof memoryGraph>;
let patched: Array<{ id: string; params: Record<string, unknown> }>;
const calls: string[] = [];
const lease = {
  linkPose: (eye: string, sink: string) => (calls.push(`pose ${eye} ${sink}`), () => void calls.push(`unpose ${eye}`)),
  drive: (eye: string, source: string) => (calls.push(`drive ${eye} ${source}`), () => void calls.push(`end ${eye}`)),
};
const start = (more: Partial<MarkerServoOptions> = {}) =>
  startMarkerServo({ owner: "cal", lease, cameras: { L: camera("SL"), C: camera("SC"), R: camera("SR") }, params: () => ({ id: 1, kp: 16 }), ...more });
const says = (eye: string, more: Partial<MarkerServoResult>) =>
  graph.emit(`win/cal/servo/${eye}`, { run: 1, seen: true, at: { x: 0, y: 0 }, limited: false, ...more });

beforeEach(() => {
  graph = memoryGraph();
  patched = [];
  calls.length = 0;
  setGraph({ ...graph, patch: (owner, id, params) => (patched.push({ id, params: params as Record<string, unknown> }), graph.patch(owner, id, params)) });
});

it("declares each eye's way from its detector to its mirror, links it, and takes it away in order", () => {
  const servo = start();
  const from = (id: string) => graphReport().find((row) => row.id === id)?.inputs.map((input) => input.from);
  expect(from("win/cal/mirror/L")).toEqual(["win/cal/servo/L"]);
  expect(from("win/cal/servo/L")).toEqual(["camera/SL/detect", "camera/SC/detect"]);
  expect(calls).toEqual(["pose L win/cal/servo/L", "pose R win/cal/servo/R", "drive L win/cal/mirror/L", "drive R win/cal/mirror/R"]);
  calls.length = 0;
  servo.stop();
  expect(calls).toEqual(["end L", "end R", "unpose L", "unpose R"]);
  expect(graphReport()).toEqual([]);
});

it("pins one eye, keeps the pin through a new gain, and lets it go", () => {
  let kp = 16;
  const servo = start({ params: () => ({ id: 1, kp }) });
  servo.override.L.engage({ x: 3, y: 4 });
  kp = 8;
  servo.refresh();
  expect(patched.slice(-2)).toEqual([
    { id: "win/cal/servo/L", params: { id: 1, kp: 8, run: 1, hold: { x: 3, y: 4 } } },
    { id: "win/cal/servo/R", params: { id: 1, kp: 8, run: 1 } },
  ]);
  expect([servo.override.L.engaged, servo.override.R.engaged]).toEqual([true, false]);
  servo.override.L.release();
  expect(patched.at(-1)!.params).toEqual({ id: 1, kp: 8, run: 1 });
  servo.stop();
});

it("a restart is a new run on new links", () => {
  const servo = start();
  calls.length = 0;
  servo.restart();
  expect(patched.map(({ params }) => params.run)).toEqual([2, 2]);
  expect(calls).toEqual(["end L", "drive L win/cal/mirror/L", "end R", "drive R win/cal/mirror/R"]);
  servo.stop();
});

it("hands the session each change of refusal, and names an eye at its limit", () => {
  const onRefusal = vi.fn();
  const servo = start({ onRefusal });
  says("L", { limited: true });
  expect([servo.atLimit("L"), servo.atLimit("R")]).toEqual([true, false]);
  says("L", { refused: "Range" });
  says("L", { refused: "Range" });
  expect(servo.atLimit("L")).toBe(true);
  says("L", {});
  expect(onRefusal.mock.calls).toEqual([["L", "Range"], ["L", null]]);
  expect(servo.atLimit("L")).toBe(false);
  servo.stop();
});

it("reports the first refusal of a run without a session handler", () => {
  const seen: string[] = [];
  onReport((scope, message) => scope === "marker-servo" && seen.push(message));
  const servo = start();
  for (let i = 0; i < 3; i++) says("R", { refused: "Range" });
  expect(seen).toEqual(["Mirror setpoint refused: Range"]);
  servo.stop();
});
