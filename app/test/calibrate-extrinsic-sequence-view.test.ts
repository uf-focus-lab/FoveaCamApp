import { describe, expect, it } from "vitest";
import type { ConnectorPeer } from "@lib/connector/types";
import type { PlatformSequence, SequenceGrid } from "@modules/calibrate-extrinsic/contract";
import { blocks, endFault, gridDone, inWords, mapPoints, mapReach, plannedGrid, platformOf } from "@modules/calibrate-extrinsic/sequence-view";
import { NO_CONNECTOR } from "@src/connector/model";

const idle: PlatformSequence = { phase: "idle", index: 0, grid: null, lastFault: null, box: null };
const box: PlatformSequence["box"] = { pan: [-2, 4], tilt: [-1, 1] };
const lost = { code: "no_marker", message: "No marker on R." };
const peer = (name: string, command: string): ConnectorPeer => ({
  name, kind: "platform", dial: null, address: "", connectedAt: 0, commands: [{ name: command, unavailable: null, runnable: false }],
});
const on = { ...NO_CONNECTOR, config: { ...NO_CONNECTOR.config, enabled: true } };
const present = platformOf({ ...on, peers: [peer("table", "moveTo"), peer("strip", "describe")] });

describe("platform presence", () => {
  it("is the one accessory that offers moveTo", () => {
    expect(present).toEqual({ state: "present", name: "table", title: "Platform · table" });
    expect(platformOf({ ...on, peers: [peer("a", "moveTo"), peer("b", "moveTo")] })).toMatchObject({ state: "ambiguous", title: expect.stringContaining("a, b") });
    expect(platformOf(on)).toEqual({ state: "absent", name: "—", title: "No connected accessory offers moveTo" });
    expect(platformOf(NO_CONNECTOR)).toEqual({ state: "absent", name: "—", title: "The connector is off" });
  });
});

describe("why a button is off", () => {
  const all = { platform: present, sequence: { ...idle, box }, notReady: null, halted: false, untracked: [] as string[] };
  it("names the first thing in the way", () => {
    expect(blocks(all)).toEqual({ limits: null, grid: null, capture: null, samples: null });
    expect(blocks({ ...all, sequence: idle })).toEqual({ limits: null, grid: "Find the limits first", capture: null, samples: null });
    expect(blocks({ ...all, platform: platformOf(on) })).toMatchObject({ limits: "No connected accessory offers moveTo", grid: "No connected accessory offers moveTo", capture: null, samples: null });
    expect(blocks({ ...all, sequence: { phase: "zigzag", box } })).toEqual({ limits: "A sequence is running", grid: "A sequence is running", capture: "A sequence is running", samples: "A sequence is running" });
    expect(blocks({ ...all, halted: true })).toEqual({ limits: "The mirror output is switched off.", grid: "The mirror output is switched off.", capture: "The mirror output is switched off.", samples: null });
    expect(blocks({ ...all, untracked: ["L", "R"] })).toEqual({ limits: null, grid: null, capture: "No marker on L, R", samples: null });
    expect(blocks({ ...all, notReady: "The controller is not connected" }).limits).toBe("The controller is not connected");
  });
});

/** 3 x 2, its first points answered. */
const grid = (...states: SequenceGrid["points"][number]["state"][]): SequenceGrid => {
  const planned = plannedGrid(box!, 3, 2);
  return { ...planned, points: planned.points.map((point, i) =>
    ({ ...point, state: states[i] ?? "pending", ...(states[i] === "skipped" && { fault: lost }) })) };
};

describe("map", () => {
  it("walks the box row by row, back and forth, and marks the point in work", () => {
    const points = mapPoints(grid("sampled", "skipped"), { phase: "zigzag", index: 3 });
    expect(points.map(({ pan, tilt }) => [pan, tilt])).toEqual([[-2, -1], [1, -1], [4, -1], [4, 1], [1, 1], [-2, 1]]);
    expect(points.map(({ state }) => state)).toEqual(["sampled", "skipped", "current", "pending", "pending", "pending"]);
    expect(points[1].title).toBe("2 · +1.0° −1.0° · no_marker · No marker on R.");
  });
  it("leaves the point a stop interrupted open", () => {
    expect(mapPoints(grid("sampled"), { phase: "idle", index: 2 })[1].state).toBe("pending");
  });
  it("covers centre and the whole box", () => {
    expect(mapReach(box)).toBeGreaterThan(4);
    expect(mapReach({ pan: [0, 0], tilt: [0, 0] })).toBeGreaterThan(0);
  });
});

describe("the fault that ended a sequence", () => {
  const stopped = { code: "stopped", message: "" };
  it("is not the one that ended an arm or skipped a point", () => {
    const done = grid("sampled", "sampled", "skipped", "sampled", "sampled", "sampled");
    expect(endFault({ ...idle, box, index: 9, lastFault: lost })).toBeNull();
    expect(endFault({ ...idle, box, index: 6, grid: done, lastFault: lost })).toBeNull();
    expect(endFault({ ...idle, phase: "zigzag", box, index: 3, grid: grid("sampled", "skipped"), lastFault: lost })).toBeNull();
    expect(endFault({ ...idle, index: 3, lastFault: stopped })).toBe(stopped);
    expect(endFault({ ...idle, box, index: 3, grid: grid("sampled", "sampled"), lastFault: stopped })).toBe(stopped);
  });
});

it("hands over to the fit once no point is left", () => {
  const all = grid("sampled", "sampled", "skipped", "sampled", "sampled", "sampled");
  expect(gridDone({ ...idle, grid: all })).toBe(true);
  expect(gridDone({ ...idle, phase: "zigzag", grid: all })).toBe(false);
  expect(gridDone({ ...idle, grid: grid("sampled") })).toBe(false);
  expect(gridDone(idle)).toBe(false);
});

it("says a fault in words and keeps its code for the tooltip", () => {
  expect(inWords(lost)).toEqual({ text: "No marker on R", title: "No marker on R. · no_marker" });
  expect(inWords({ code: "no_ack", message: "" })).toEqual({ text: "no ack", title: "no_ack" });
});
