// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { idleRolling, type RollingTelemetry, type TargetExposure } from "@modules/multi-fovea/contract";
import { TargetFrames } from "@modules/multi-fovea/frame-routing";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";

function image(us: number, value: number) {
  return { data: new Uint8Array([value, 0, 0, 255]).buffer, shape: [1, 1], channels: 4,
    meta: { deviceTimestamp: BigInt(us) * 1000n } };
}

const first: TargetExposure = { id: "A", revision: 1, run: 7, visit: 1, marker: 0,
  scheduledTriggerUs: 18_000, pulseUs: 2_000, endUs: 20_000, eyes: ["L", "R"], paired: true };
const second: TargetExposure = { ...first, id: "B", visit: 2, endUs: 65_000, eyes: ["L"], paired: false };
function running(exposures: TargetExposure[]): RollingTelemetry {
  const targets = rigTargets();
  targets[0].autoVergence = true;
  return { ...idleRolling(), phase: "running", targets, revisions: { A: 1, B: 1, C: 1 },
    eyeEnabledSince: { A: { L: 1, R: 1 }, B: { L: 1 }, C: { R: 1 } }, targetId: "B", exposures };
}

it("routes delayed frames by exposure even after the next target starts and the pipe recycles its buffer", () => {
  const adjust = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, adjust);
  frames.sync(running([]));
  const left = image(20_050, 9);
  frames.receive("L", left);
  new Uint8Array(left.data).fill(0);
  frames.sync(running([first, second]));
  frames.receive("L", image(65_010, 2));
  frames.receive("R", image(20_041, 3));
  expect(new Uint8Array(frames.frame("A", "L")!.data!)[0]).toBe(9);
  expect(new Uint8Array(frames.frame("B", "L")!.data!)[0]).toBe(2);
  expect(frames.frame("B", "R")).toBeNull();
  expect(new Uint8Array(frames.frame("A", "R")!.data!)[0]).toBe(3);
  expect(adjust).toHaveBeenCalledExactlyOnceWith("A", 1, frames.frame("A", "L"), frames.frame("A", "R"), 1, 7, 0);
});

it("pauses other targets in an enlarged gallery and keeps valid frames across revisions", () => {
  let focus: string | null = "A";
  const frames = new TargetFrames(new Map(), () => focus);
  frames.sync(running([first, second]));
  frames.receive("L", image(20_000, 1));
  frames.receive("L", image(65_000, 2));
  expect(frames.frame("B", "L")).toBeNull();
  focus = null;
  const newer: TargetExposure = { ...first, revision: 2, visit: 3, endUs: 100_000 };
  frames.sync({ ...running([first, second, newer]), revisions: { A: 2, B: 1, C: 1 } });
  expect(frames.frame("A", "L")).toEqual(image(20_000, 1));
  frames.receive("R", image(20_020, 3));
  expect(frames.frame("A", "R")).toEqual(image(20_020, 3));
  frames.receive("R", image(100_000, 4));
  frames.receive("R", image(20_030, 5));
  expect(frames.frame("A", "R")).toEqual(image(100_000, 4));
});

it("clears frames for removed targets, unassigned eyes, disabled targets and stopped sessions", () => {
  const frames = new TargetFrames(new Map());
  const status = running([first, second]);
  frames.sync(status);
  frames.receive("L", image(20_000, 1));
  frames.receive("R", image(20_000, 2));
  frames.receive("L", image(65_000, 3));

  status.targets[0].eyes = "R";
  status.targets = status.targets.filter(t => t.id !== "B");
  frames.sync({ ...status, revisions: { A: 2, C: 1 }, eyeEnabledSince: { A: { R: 1 }, C: { R: 1 } } });
  expect(frames.frame("A", "L")).toBeNull();
  expect(frames.frame("A", "R")).toEqual(image(20_000, 2));
  expect(frames.frame("B", "L")).toBeNull();
  frames.receive("L", image(20_000, 1));
  expect(frames.frame("A", "L")).toBeNull();

  status.targets[0].enabled = false;
  frames.sync({ ...status, revisions: { A: 3, C: 1 }, eyeEnabledSince: { C: { R: 1 } } });
  expect(frames.frame("A", "R")).toBeNull();
  status.targets[0].enabled = true;
  const newest: TargetExposure = { ...first, revision: 4, visit: 3, endUs: 100_000 };
  frames.sync({ ...status, revisions: { A: 4, C: 1 },
    eyeEnabledSince: { A: { R: 4 }, C: { R: 1 } }, exposures: [first, newest] });
  frames.receive("R", image(20_000, 1));
  expect(frames.frame("A", "R")).toBeNull();
  frames.receive("R", image(100_000, 4));
  expect(frames.frame("A", "R")).toEqual(image(100_000, 4));
  frames.sync({ ...status, phase: "stopping" });
  expect(frames.frame("A", "R")).toBeNull();
});

it("rejects old frames on a reassigned eye even when the intermediate revision is coalesced", () => {
  const frames = new TargetFrames(new Map());
  frames.sync(running([first]));
  frames.receive("L", image(20_000, 1));
  frames.receive("R", image(20_000, 2));

  const delayed = { ...first, visit: 2, endUs: 40_000 };
  const newLeft = { ...first, revision: 3, visit: 3, endUs: 60_000 };
  const stereoAgain = running([first, delayed, newLeft]);
  frames.sync({ ...stereoAgain, revisions: { ...stereoAgain.revisions, A: 3 },
    eyeEnabledSince: { ...stereoAgain.eyeEnabledSince, A: { L: 3, R: 1 } } });
  expect(frames.frame("A", "L")).toBeNull();
  expect(frames.frame("A", "R")).toEqual(image(20_000, 2));

  frames.receive("L", image(40_000, 3));
  frames.receive("R", image(40_000, 4));
  expect(frames.frame("A", "L")).toBeNull();
  expect(frames.frame("A", "R")).toEqual(image(40_000, 4));
  frames.receive("L", image(60_000, 5));
  expect(frames.frame("A", "L")).toEqual(image(60_000, 5));
});

it("never estimates disparity across distinct exposure markers", () => {
  const adjust = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, adjust);
  frames.sync(running([first, { ...first, marker: 1, endUs: 40_000 }]));
  frames.receive("L", image(20_000, 1));
  frames.receive("R", image(40_000, 2));
  expect(adjust).not.toHaveBeenCalled();
  frames.receive("L", image(40_012, 3));
  expect(adjust).toHaveBeenCalledOnce();
});

it("keeps both eyes from sequential markers in one visit when images arrive out of order", () => {
  const adjust = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, adjust);
  const left: TargetExposure = { ...first, eyes: ["L"], paired: false };
  const right: TargetExposure = { ...left, eyes: ["R"], marker: 1, endUs: 26_000 };
  frames.sync(running([left]));
  frames.receive("R", image(26_000, 2));
  frames.sync(running([left, right]));
  frames.receive("L", image(20_000, 1));
  expect(new Uint8Array(frames.frame("A", "L")!.data!)[0]).toBe(1);
  expect(new Uint8Array(frames.frame("A", "R")!.data!)[0]).toBe(2);
  expect(adjust).not.toHaveBeenCalled();
});

it("routes normal and steered exposures through drag and release without applying stale stereo feedback", () => {
  let dragging: string | null = null;
  const adjust = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, adjust, () => dragging);
  const steered = { ...first, visit: 3, endUs: 100_000, steered: true };
  const pending = { ...steered, visit: 4, endUs: 140_000 };
  const newer = { ...first, revision: 2, visit: 5, endUs: 180_000 };
  const status = running([first, second, steered, pending, newer]);
  frames.sync(status);
  frames.receive("L", image(20_000, 1));
  dragging = "A";
  frames.receive("R", image(20_000, 1));
  frames.receive("L", image(65_000, 3));
  expect(frames.frame("A", "R")).toEqual(image(20_000, 1));
  expect(frames.frame("B", "L")).toEqual(image(65_000, 3));
  frames.receive("L", image(100_000, 2));
  frames.receive("R", image(100_000, 2));
  expect(frames.frame("A", "L")).toEqual(image(100_000, 2));
  expect(adjust).not.toHaveBeenCalled();

  dragging = null;
  frames.sync({ ...status, revisions: { A: 2, B: 1, C: 1 },
    tracks: [{ id: "A", status: "seeding", bbox: null, angle: null, ageMs: null, reason: null }] });
  expect(frames.frame("A", "R")).toEqual(image(100_000, 2));
  frames.receive("L", image(140_000, 4));
  frames.receive("R", image(140_000, 4));
  expect(frames.frame("A", "R")).toEqual(image(140_000, 4));
  expect(adjust).not.toHaveBeenCalled();

  frames.sync({ ...status, revisions: { A: 2, B: 1, C: 1 } });
  frames.receive("L", image(180_000, 5));
  frames.receive("R", image(180_000, 5));
  expect(adjust).toHaveBeenCalledExactlyOnceWith("A", 2, image(180_000, 5), image(180_000, 5), 5, 7, 0);
  expect(frames.frame("B", "L")).toEqual(image(65_000, 3));
});


it("keeps pixels at capture gain and labels them with the matching visit's display gain", () => {
  const gain = { requestedGainDb: 12, physicalGainDb: 4, digitalGainDb: 8 };
  const frames = new TargetFrames(new Map());
  frames.sync(running([{ ...first, gain: { L: gain } }]));
  const source = image(20_000, 35);
  frames.receive("L", source);
  const frame = frames.frame("A", "L");
  expect(frame?.data).toEqual(source.data);
  expect(frame?.meta).toMatchObject({ gain, targetExposure: { id: "A", revision: 1, run: 7, visit: 1, marker: 0 } });
  expect(source.meta).toEqual({ deviceTimestamp: 20_000_000n });
});

it("uses the gain and luma of the matched raw frame and drops a decoder result after stopping", () => {
  const source = { ...image(20_000, 12), shape: [2, 3], channels: 1, data: new ArrayBuffer(6) };
  const preview = { pipeId: "raw", width: 2, height: 2, blackLevelPct: 1 };
  const gain = { requestedGainDb: 12, physicalGainDb: 0, digitalGainDb: 12, auto: true as const };
  const deliveries: ((data: ArrayBuffer, level: number) => void)[] = [];
  const decode = vi.fn((_eye, _id, _input, deliver) => { deliveries.push(deliver); });
  const observe = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, undefined, undefined, observe, decode);
  const secondMarker = { ...first, gain: { L: gain }, marker: 1, endUs: 120_000 };
  const status = running([{ ...first, gain: { L: gain } }, secondMarker]);
  frames.sync(status);
  frames.receive("L", source, preview);
  const output = new ArrayBuffer(16);
  expect(decode.mock.calls[0][1]).toBe("A");
  expect(decode.mock.calls[0][2]).toMatchObject({ width: 2, height: 2, blackLevelPct: 1, digitalGainDb: 12 });
  expect(decode.mock.calls[0][2].data).not.toBe(source.data);
  expect(frames.frame("A", "L")).toBeNull();
  deliveries[0](output, 0.125);
  expect(observe).toHaveBeenCalledExactlyOnceWith({ id: "A", revision: 1, run: 7, visit: 1, marker: 0,
    eye: "L", luma: 0.125 });
  expect(frames.frame("A", "L")).toMatchObject({ data: output, shape: [2, 2], channels: 4,
    meta: { gain, gainApplied: true, blackLevelPct: 1 } });
  frames.receive("L", { ...source, meta: { deviceTimestamp: 120_000_000n } }, preview);
  frames.sync({ ...status, phase: "stopping" });
  deliveries[1](output, 0.25);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(frames.frame("A", "L")).toBeNull();
});

it("joins an armed frame that arrives before the first started visit status", () => {
  const frames = new TargetFrames(new Map());
  frames.sync({ ...idleRolling(), phase: "starting" });
  frames.receive("L", image(20_002, 9)); // Free-running preview before arm.
  frames.sync({ ...idleRolling(), phase: "starting", triggerDelayUs: 0 });
  frames.receive("L", image(20_000, 42));
  frames.sync(running([]));
  expect(frames.frame("A", "L")).toBeNull();
  frames.sync(running([first]));
  expect(frames.frame("A", "L")).toEqual(image(20_000, 42));
});
