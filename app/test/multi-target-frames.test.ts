// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { idleRolling, type RollingTelemetry, type TargetExposure } from "@modules/multi-fovea/contract";
import { gainStages, TargetFrames } from "@modules/multi-fovea/frame-routing";
import { rigTargets } from "./helpers/rig-targets";

const PULSE_US = 2_000;

/** A fovea frame: sequence, capture time just after the strobe rise. */
function image(seq: number, riseUs: number, value: number) {
  return { data: new Uint8Array([value, 0, 0, 255]).buffer, shape: [1, 1], channels: 4,
    meta: { seq, deviceTimestamp: BigInt(riseUs + 50) * 1000n } };
}

function eye(riseUs: number) {
  return { riseUs: BigInt(riseUs), fallUs: BigInt(riseUs + PULSE_US), riseNs: BigInt(riseUs) * 1000n,
    fallNs: BigInt(riseUs + PULSE_US) * 1000n, seqAtRise: 0, seqAtFall: 0, atRise: { x: 0, y: 0 }, atFall: { x: 0, y: 0 },
    segments: [], mirror: [], lagUs: { x: 0, y: 0 }, intended: null, trackUpdates: [] };
}

/** One exposure of target `id`; `riseUs` per eye on the host clock. */
function exposure(id: string, exposureId: number, rise: { L?: number; R?: number }, extra: Partial<TargetExposure> = {}): TargetExposure {
  const cameras = (["L", "R"] as const).filter(e => rise[e] !== undefined);
  const triggerUs = Math.min(...cameras.map(e => rise[e]!));
  return {
    id, revision: 1, eyes: [...cameras], paired: cameras.length === 2,
    record: {
      id: exposureId, frameId: exposureId, status: "Ok", cameras: [...cameras], origin: "visit", visitId: exposureId,
      requestId: null, occurrence: 0, triggerUs: BigInt(triggerUs), releaseUs: BigInt(triggerUs + PULSE_US),
      triggerNs: BigInt(triggerUs) * 1000n, releaseNs: BigInt(triggerUs + PULSE_US) * 1000n,
      plannedOpenUs: BigInt(triggerUs), pulseUs: PULSE_US, maxLateWriteUs: 0, calibrationId: "c", profile: "baseline",
      modelCheck: null, left: rise.L !== undefined ? eye(rise.L) : null, right: rise.R !== undefined ? eye(rise.R) : null,
    } as TargetExposure["record"],
    ...extra,
  };
}

const first = exposure("A", 1, { L: 20_000, R: 20_000 });
const second = exposure("B", 2, { L: 65_000 });

function running(exposures: TargetExposure[]): RollingTelemetry {
  const targets = rigTargets();
  targets[0].autoVergence = true;
  return { ...idleRolling(), phase: "running", targets, revisions: { A: 1, B: 1, C: 1 },
    eyeEnabledSince: { A: { L: 1, R: 1 }, B: { L: 1 }, C: { R: 1 } }, targetId: "B", exposures };
}

const value = (frames: TargetFrames, id: string, eye: "L" | "R") => {
  const data = frames.frame(id, eye)?.data;
  return data ? new Uint8Array(data)[0] : null;
};

it("routes frames by exposure even when they arrive before their records and the pipe recycles its buffer", () => {
  const adjust = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, adjust);
  frames.sync(running([]));
  const left = image(10, 20_000, 9);
  frames.receive("L", left);
  new Uint8Array(left.data).fill(0);
  frames.sync(running([first, second]));
  frames.receive("L", image(11, 65_000, 2));
  frames.receive("R", image(40, 20_000, 3));
  expect(value(frames, "A", "L")).toBe(9);
  expect(value(frames, "B", "L")).toBe(2);
  expect(frames.frame("B", "R")).toBeNull();
  expect(value(frames, "A", "R")).toBe(3);
  expect(adjust).toHaveBeenCalledExactlyOnceWith("A", 1, frames.frame("A", "L"), frames.frame("A", "R"), 1);
});

it("anchors a frame by its strobe when an earlier exposure lost its frame, and pairs stereo per exposure", () => {
  const adjust = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, adjust);
  const third = exposure("A", 3, { L: 100_000, R: 100_000 });
  frames.sync(running([first, third]));
  frames.receive("L", image(5, 20_000, 1));
  frames.receive("R", image(7, 100_000, 4));
  expect(value(frames, "A", "R")).toBe(4);
  expect(adjust).not.toHaveBeenCalled();
  frames.receive("L", image(6, 100_000, 3));
  expect(value(frames, "A", "L")).toBe(3);
  expect(adjust).toHaveBeenCalledExactlyOnceWith("A", 1, frames.frame("A", "L"), frames.frame("A", "R"), 3);
});

it("clears frames for removed targets, unassigned eyes, disabled targets and stopped sessions", () => {
  const frames = new TargetFrames(new Map());
  const status = running([first, second]);
  frames.sync(status);
  frames.receive("L", image(1, 20_000, 1));
  frames.receive("R", image(1, 20_000, 2));
  frames.receive("L", image(2, 65_000, 3));

  status.targets[0].eyes = "R";
  status.targets = status.targets.filter(t => t.id !== "B");
  frames.sync({ ...status, revisions: { A: 2, C: 1 }, eyeEnabledSince: { A: { R: 1 }, C: { R: 1 } } });
  expect(frames.frame("A", "L")).toBeNull();
  expect(value(frames, "A", "R")).toBe(2);
  expect(frames.frame("B", "L")).toBeNull();

  status.targets[0].enabled = false;
  frames.sync({ ...status, revisions: { A: 3, C: 1 }, eyeEnabledSince: { C: { R: 1 } } });
  expect(frames.frame("A", "R")).toBeNull();
  frames.sync({ ...status, phase: "stopping" });
  expect(frames.frame("A", "R")).toBeNull();
});

it("skips exposures that did not open", () => {
  const frames = new TargetFrames(new Map());
  const late = exposure("A", 1, { L: 20_000 });
  late.record.status = "Late";
  frames.sync(running([late]));
  frames.receive("L", image(1, 20_000, 1));
  expect(frames.frame("A", "L")).toBeNull();
});

it("keeps pixels at capture gain and labels them with the exposure's display gain", () => {
  const gain = { requestedGainDb: 12, physicalGainDb: 4, digitalGainDb: 8 };
  const frames = new TargetFrames(new Map());
  frames.sync(running([{ ...first, gain: { L: gain } }]));
  const source = image(1, 20_000, 35);
  frames.receive("L", source);
  const frame = frames.frame("A", "L");
  expect(frame?.data).toEqual(source.data);
  expect(frame?.meta).toMatchObject({ gain });
  expect(source.meta).toEqual({ seq: 1, deviceTimestamp: 20_050_000n });
});

it("observes the gain of the matched raw frame by exposure and drops a decoder result after stopping", () => {
  const preview = { pipeId: "raw", width: 2, height: 2 };
  const raw = (seq: number, riseUs: number) => ({ ...image(seq, riseUs, 12), shape: [2, 3], channels: 1, data: new ArrayBuffer(6) });
  const gain = { requestedGainDb: 12, physicalGainDb: 0, digitalGainDb: 12, auto: true as const };
  const deliveries: ((data: ArrayBuffer, level: number) => void)[] = [];
  const decode = vi.fn((_eye, _id, _input, deliver) => { deliveries.push(deliver); });
  const observe = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, undefined, undefined, observe, decode);
  const later = exposure("A", 9, { L: 120_000 }, { gain: { L: gain } });
  const status = running([{ ...first, gain: { L: gain } }, later]);
  frames.sync(status);
  const source = raw(1, 20_000);
  frames.receive("L", source, preview, 1);
  const output = new ArrayBuffer(16);
  expect(decode.mock.calls[0][1]).toBe("A");
  expect(decode.mock.calls[0][2]).toMatchObject({ width: 2, height: 2, blackLevelPct: 1, digitalGainDb: 12 });
  expect(decode.mock.calls[0][2].data).not.toBe(source.data);
  expect(frames.frame("A", "L")).toBeNull();
  deliveries[0](output, 0.125);
  expect(observe).toHaveBeenCalledExactlyOnceWith({ id: "A", revision: 1, exposureId: 1, eye: "L", luma: 0.125 });
  expect(frames.frame("A", "L")).toMatchObject({ data: output, shape: [2, 2], channels: 4,
    meta: { gain, gainApplied: true, blackLevelPct: 1 } });
  frames.receive("L", raw(2, 120_000), preview);
  frames.sync({ ...status, phase: "stopping" });
  deliveries[1](output, 0.25);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(frames.frame("A", "L")).toBeNull();
});

it("routes frames past skipped visits, which have no frame", () => {
  const frames = new TargetFrames(new Map(), undefined, vi.fn());
  const skip = (id: string, exposureId: number) => {
    const e = exposure(id, exposureId, { L: 0 });
    return { ...e, record: { ...e.record, status: "Skipped", reason: "deadline", triggerNs: null, releaseNs: null, left: null } };
  };
  const after = exposure("A", 4, { L: 140_000 });
  frames.sync(running([skip("B", 1), skip("B", 2), exposure("B", 3, { L: 65_000 }), after]));
  frames.receive("L", image(30, 65_000, 5));
  frames.receive("L", image(31, 140_000, 6));
  expect(value(frames, "B", "L")).toBe(5);
  expect(value(frames, "A", "L")).toBe(6);
});

it("routes a frame flown at a lost track's held aim as lost, and feeds it to no measurement", () => {
  const adjust = vi.fn();
  const gain = vi.fn();
  const frames = new TargetFrames(new Map(), undefined, adjust, undefined, gain);
  frames.sync(running([exposure("A", 1, { L: 20_000, R: 20_000 }, { trackLost: true })]));
  frames.receive("L", image(10, 20_000, 9));
  frames.receive("R", image(11, 20_000, 8));
  expect(frames.frame("A", "L")?.meta).toMatchObject({ trackLost: true });
  expect(value(frames, "A", "R")).toBe(8);
  expect(adjust).not.toHaveBeenCalled();
  expect(gain).not.toHaveBeenCalled();
});

it("shows a frame with the digital gain it still lacks", () => {
  const frames = new TargetFrames(new Map());
  const gain = { requestedGainDb: 12, physicalGainDb: 6, digitalGainDb: 6 };
  frames.sync(running([exposure("A", 1, { L: 20_000, R: 20_000 }, { gain: { L: gain } })]));
  frames.receive("L", image(10, 20_000, 9), undefined, 5);
  frames.receive("R", image(10, 20_000, 9));
  expect(gainStages(frames.frame("A", "L")!)).toEqual({ gainDb: 6, black: 0.05 });
  expect(gainStages(frames.frame("A", "R")!)).toEqual({});
  const decoded = frames.frame("A", "L")!;
  expect(gainStages({ ...decoded, meta: { ...decoded.meta, gainApplied: true } as never })).toEqual({});
});
