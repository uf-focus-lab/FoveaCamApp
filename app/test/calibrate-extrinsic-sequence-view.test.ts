import { describe, expect, it } from "vitest";
import type { ConnectorPeer, Operation } from "@lib/connector/types";
import type { PlatformSequence } from "@modules/calibrate-extrinsic/contract";
import {
  blocks, endFault, follow, loggedGrid, mapPoints, mapReach, NO_TRACK, outcome, platformOf, type Track,
} from "@modules/calibrate-extrinsic/sequence-view";
import { NO_CONNECTOR } from "@src/connector/model";

const idle: PlatformSequence = { phase: "idle", index: 0, total: null, lastFault: null, box: null };
const box: PlatformSequence["box"] = { pan: [-2, 4], tilt: [-1, 1] };
const lost = { code: "no_marker", message: "No marker on R." };
const peer = (name: string, command: string): ConnectorPeer => ({
  name, kind: "platform", address: "", connectedAt: 0, commands: [{ name: command, unavailable: null, runnable: false }],
});
const on = { ...NO_CONNECTOR, config: { ...NO_CONNECTOR.config, enabled: true } };
const present = platformOf({ ...on, peers: [peer("table", "moveTo"), peer("strip", "describe")] });

describe("platform presence", () => {
  it("is the one accessory that offers moveTo", () => {
    expect(present).toEqual({ state: "present", title: "Platform · table" });
    expect(platformOf({ ...on, peers: [peer("a", "moveTo"), peer("b", "moveTo")] })).toMatchObject({ state: "ambiguous", title: expect.stringContaining("a, b") });
    expect(platformOf(on)).toEqual({ state: "absent", title: "No connected accessory offers moveTo" });
    expect(platformOf(NO_CONNECTOR)).toEqual({ state: "absent", title: "The connector is off" });
  });
});

describe("why a button is off", () => {
  const all = { platform: present, sequence: { ...idle, box }, notReady: null, untracked: [] as string[] };
  it("names the first thing in the way", () => {
    expect(blocks(all)).toEqual({ limits: null, grid: null, capture: null });
    expect(blocks({ ...all, sequence: idle })).toEqual({ limits: null, grid: "Find the limits first", capture: null });
    expect(blocks({ ...all, platform: platformOf(on) })).toMatchObject({ limits: "No connected accessory offers moveTo", grid: "No connected accessory offers moveTo", capture: null });
    expect(blocks({ ...all, sequence: { phase: "zigzag", box } })).toEqual({ limits: "A sequence is running", grid: "A sequence is running", capture: "A sequence is running" });
    expect(blocks({ ...all, untracked: ["L", "R"] })).toEqual({ limits: null, grid: null, capture: "No marker on L, R" });
    expect(blocks({ ...all, notReady: "The controller is not connected" }).limits).toBe("The controller is not connected");
  });
});

describe("point outcomes", () => {
  const run = (track: Track, steps: [Partial<PlatformSequence>, number][]) =>
    steps.reduce((at, [patch, samples]) => follow(at, { ...idle, phase: "zigzag", total: 4, box, ...patch }, samples), track);

  it("tells sampled from skipped by the records, also for the same fault twice in a row", () => {
    const track = run(NO_TRACK, [
      [{ index: 1 }, 7], [{ index: 1 }, 8], [{ index: 2 }, 8], [{ index: 2, lastFault: lost }, 8], [{ index: 3, lastFault: lost }, 8],
      [{ index: 4, lastFault: lost }, 8], [{ index: 4, lastFault: lost }, 9], [{ phase: "idle", index: 4, lastFault: lost }, 9],
    ]);
    expect(track.marks).toEqual({ 1: { state: "sampled" }, 2: { state: "skipped", fault: lost }, 3: { state: "skipped", fault: lost }, 4: { state: "sampled" } });
  });

  it("credits a sample that arrives together with the next point to the point before", () => {
    expect(run(NO_TRACK, [[{ index: 1 }, 0], [{ index: 2 }, 1], [{ index: 2 }, 1]]).marks).toEqual({ 1: { state: "sampled" } });
  });

  it("leaves the point a stop interrupted open, and starts over for the next grid", () => {
    const stopped = run(NO_TRACK, [[{ index: 1 }, 0], [{ index: 2 }, 1], [{ phase: "idle", index: 2, lastFault: { code: "stopped", message: "" } }, 1]]);
    expect(stopped.marks).toEqual({ 1: { state: "sampled" } });
    expect(follow(stopped, { ...idle, phase: "zigzag", box }, 1).marks).toEqual({});
  });

  it("takes the final answer of a finished grid", () => {
    expect(outcome(3, [{ index: 2, pan: 0, tilt: 0, fault: lost }])).toEqual({ 1: { state: "sampled" }, 2: { state: "skipped", fault: lost }, 3: { state: "sampled" } });
  });
});

describe("map", () => {
  const grid = { cols: 3, rows: 2 };
  it("walks the box row by row, back and forth", () => {
    const points = mapPoints(box!, grid, { phase: "zigzag", index: 4, total: 6 }, { 1: { state: "sampled" }, 2: { state: "skipped", fault: lost } });
    expect(points.map(({ pan, tilt }) => [pan, tilt])).toEqual([[-2, -1], [1, -1], [4, -1], [4, 1], [1, 1], [-2, 1]]);
    expect(points.map(({ state }) => state)).toEqual(["sampled", "skipped", "passed", "current", "pending", "pending"]);
    expect(points[1].title).toBe("2 · +1.0° −1.0° · no_marker · No marker on R.");
  });
  it("shows the next grid as pending after the limits were found", () => {
    expect(mapPoints(box!, grid, { phase: "idle", index: 5, total: null }, {}).every(({ state }) => state === "pending")).toBe(true);
  });
  it("covers centre and the whole box", () => {
    expect(mapReach(box)).toBeGreaterThan(4);
    expect(mapReach({ pan: [0, 0], tilt: [0, 0] })).toBeGreaterThan(0);
  });
});

describe("a grid an accessory asked for", () => {
  const operation = (seq: number, patch: Partial<Operation>): Operation =>
    ({ seq, t: seq, who: "table", command: "calibrate-extrinsic.runZigzag", args: { cols: 3, rows: 2 }, status: "running", ...patch });
  it("is read from the log, with the failed points once it ended", () => {
    expect(loggedGrid([operation(1, {})])).toEqual({ t: 1, grid: { cols: 3, rows: 2 }, skipped: null });
    expect(loggedGrid([operation(1, {}), operation(2, { status: "ok", result: { captured: 6, skipped: [] } })])).toMatchObject({ t: 2, skipped: [] });
    expect(loggedGrid([operation(1, { command: "table.moveTo" })])).toBeNull();
  });
});

describe("the fault that ended a sequence", () => {
  const stopped = { code: "stopped", message: "" };
  it("is not the one that ended an arm or skipped a point", () => {
    expect(endFault({ ...idle, box, index: 9, lastFault: lost })).toBeNull();
    expect(endFault({ ...idle, box, index: 6, total: 6, lastFault: lost })).toBeNull();
    expect(endFault({ ...idle, phase: "zigzag", box, index: 3, total: 6, lastFault: lost })).toBeNull();
    expect(endFault({ ...idle, index: 3, lastFault: stopped })).toBe(stopped);
    expect(endFault({ ...idle, box, index: 3, total: 6, lastFault: stopped })).toBe(stopped);
  });
});
