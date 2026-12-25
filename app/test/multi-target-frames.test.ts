// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { idleRolling, type RollingTelemetry, type TargetExposure } from "@modules/multi-fovea/contract";
import { TargetFrames, type EyeFrames, type TargetTile } from "@modules/multi-fovea/frame-routing";
import type { Develop } from "@lib/surface/stages";
import { rigTargets } from "./helpers/rig-targets";

const PULSE_US = 2_000;

/** What the surface worker holds: `shown` names the frame each tile was given last. */
function worker(mosaic = false) {
  const shown = new Map<string, { value: number; develop: Develop }>();
  const feeds = new Map<string, never>();
  const levels: { seq: number; answer: (luma: number | null) => void }[] = [];
  const rasters: number[] = [];
  const order: string[] = [];
  const of = (values: Map<number, number>): EyeFrames => ({
    mosaic,
    show(key, seq, develop) {
      order.push("show " + seq);
      shown.set(key, { value: values.get(seq)!, develop });
      if (!feeds.has(key)) feeds.set(key, { ring: feeds.size, shape: [1, 1], channels: 4 } as never);
      return feeds.get(key)!;
    },
    level: seq => new Promise(answer => void levels.push({ seq, answer })),
    raster: async (seq, develop) => {
      order.push("raster " + seq);
      rasters.push(seq);
      return { data: new ArrayBuffer(1), width: 1, height: 1, format: "rgba8", develop };
    },
  });
  /** A fovea frame: sequence, capture time just after the strobe rise. */
  const image = (seq: number, riseUs: number, value: number) =>
    [{ seq, deviceTimestamp: BigInt(riseUs + 50) * 1000n }, of(new Map([[seq, value]]))] as const;
  return { shown, levels, rasters, order, image };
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

const setup = (mosaic = false, ...rest: ConstructorParameters<typeof TargetFrames> extends [unknown, ...infer R] ? R : never) => {
  const surface = worker(mosaic);
  const tiles = new Map<string, TargetTile>();
  const frames = new TargetFrames(tiles, ...rest);
  const value = (id: string, eye: "L" | "R") => frames.frame(id, eye) ? surface.shown.get(eye + id)!.value : null;
  return { ...surface, tiles, frames, value };
};

it("routes frames by exposure even when they arrive before their records", () => {
  const adjust = vi.fn();
  const { frames, image, value, order } = setup(false, undefined, adjust);
  frames.sync(running([]));
  frames.receive("L", ...image(10, 20_000, 9));
  frames.sync(running([first, second]));
  frames.receive("L", ...image(11, 65_000, 2));
  frames.receive("R", ...image(40, 20_000, 3));
  expect(value("A", "L")).toBe(9);
  expect(value("B", "L")).toBe(2);
  expect(frames.frame("B", "R")).toBeNull();
  expect(value("A", "R")).toBe(3);
  expect(adjust).toHaveBeenCalledExactlyOnceWith("A", 1, expect.any(Promise), expect.any(Promise), 1);
  // The worker gives a frame away when it is shown.
  expect(order.indexOf("raster 40")).toBeLessThan(order.indexOf("show 40"));
});

it("anchors a frame by its strobe when an earlier exposure lost its frame, and pairs stereo per exposure", () => {
  const adjust = vi.fn();
  const { frames, image, value } = setup(false, undefined, adjust);
  const third = exposure("A", 3, { L: 100_000, R: 100_000 });
  frames.sync(running([first, third]));
  frames.receive("L", ...image(5, 20_000, 1));
  frames.receive("R", ...image(7, 100_000, 4));
  expect(value("A", "R")).toBe(4);
  expect(adjust).not.toHaveBeenCalled();
  frames.receive("L", ...image(6, 100_000, 3));
  expect(value("A", "L")).toBe(3);
  expect(adjust).toHaveBeenCalledExactlyOnceWith("A", 1, expect.any(Promise), expect.any(Promise), 3);
});

it("clears frames for removed targets, unassigned eyes, disabled targets and stopped sessions", () => {
  const ended = vi.fn();
  const { frames, image, value } = setup(false, undefined, undefined, undefined, undefined, undefined, ended);
  const status = running([first, second]);
  frames.sync(status);
  frames.receive("L", ...image(1, 20_000, 1));
  frames.receive("R", ...image(1, 20_000, 2));
  frames.receive("L", ...image(2, 65_000, 3));

  status.targets[0].eyes = "R";
  status.targets = status.targets.filter(t => t.id !== "B");
  frames.sync({ ...status, revisions: { A: 2, C: 1 }, eyeEnabledSince: { A: { R: 1 }, C: { R: 1 } } });
  expect(frames.frame("A", "L")).toBeNull();
  expect(value("A", "R")).toBe(2);
  expect(frames.frame("B", "L")).toBeNull();
  expect(ended.mock.calls.flat().sort()).toEqual(["LA", "LB"]);

  status.targets[0].enabled = false;
  frames.sync({ ...status, revisions: { A: 3, C: 1 }, eyeEnabledSince: { C: { R: 1 } } });
  expect(frames.frame("A", "R")).toBeNull();
  frames.sync({ ...status, phase: "stopping" });
  expect(frames.frame("A", "R")).toBeNull();
});

it("skips exposures that did not open", () => {
  const { frames, image } = setup();
  const late = exposure("A", 1, { L: 20_000 });
  late.record.status = "Late";
  frames.sync(running([late]));
  frames.receive("L", ...image(1, 20_000, 1));
  expect(frames.frame("A", "L")).toBeNull();
});

it("changes a tile with its gain and not with its frames", () => {
  const { frames, image, tiles } = setup();
  const set = vi.spyOn(tiles, "set");
  const gain = { requestedGainDb: 12, physicalGainDb: 4, digitalGainDb: 8 };
  const at = (id: number, rise: number, digitalGainDb = 8) => exposure("A", id, { L: rise }, { gain: { L: { ...gain, digitalGainDb } } });
  frames.sync(running([at(1, 20_000), at(2, 60_000), at(3, 100_000, 9)]));
  frames.receive("L", ...image(1, 20_000, 35), 5);
  expect(frames.frame("A", "L")!.stages).toEqual({ gainDb: 8, black: 0.05 });
  frames.receive("L", ...image(2, 60_000, 36), 5);
  expect(set).toHaveBeenCalledTimes(1);
  frames.receive("L", ...image(3, 100_000, 37), 5);
  expect(set).toHaveBeenCalledTimes(2);
  expect(frames.frame("A", "L")!.stages).toEqual({ gainDb: 9, black: 0.05 });
});

it("develops a mosaic with its exposure's gain, observes that gain, and drops an answer after stopping", async () => {
  const gain = { requestedGainDb: 12, physicalGainDb: 0, digitalGainDb: 12, auto: true as const };
  const observe = vi.fn();
  const { frames, image, levels, shown } = setup(true, undefined, undefined, undefined, observe);
  const later = exposure("A", 9, { L: 120_000 }, { gain: { L: gain } });
  const status = running([{ ...first, gain: { L: gain } }, later]);
  frames.sync(status);
  frames.receive("L", ...image(1, 20_000, 12), 1);
  expect(shown.get("LA")).toEqual({ value: 12, develop: { gainDb: 12, black: 0.01 } });
  expect(frames.frame("A", "L")!.stages).toEqual({});
  levels[0]!.answer(0.125);
  await Promise.resolve();
  expect(observe).toHaveBeenCalledExactlyOnceWith({ id: "A", revision: 1, exposureId: 1, eye: "L", luma: 0.125 });
  frames.receive("L", ...image(2, 120_000, 13));
  frames.sync({ ...status, phase: "stopping" });
  levels[1]!.answer(0.25);
  await Promise.resolve();
  expect(observe).toHaveBeenCalledTimes(1);
});

it("routes frames past skipped visits, which have no frame", () => {
  const { frames, image, value } = setup(false, undefined, vi.fn());
  const skip = (id: string, exposureId: number) => {
    const e = exposure(id, exposureId, { L: 0 });
    return { ...e, record: { ...e.record, status: "Skipped", reason: "deadline", triggerNs: null, releaseNs: null, left: null } };
  };
  const after = exposure("A", 4, { L: 140_000 });
  frames.sync(running([skip("B", 1), skip("B", 2), exposure("B", 3, { L: 65_000 }), after]));
  frames.receive("L", ...image(30, 65_000, 5));
  frames.receive("L", ...image(31, 140_000, 6));
  expect(value("B", "L")).toBe(5);
  expect(value("A", "L")).toBe(6);
});

it("routes a frame flown at a lost track's held aim as lost, and feeds it to no measurement", () => {
  const adjust = vi.fn();
  const gain = vi.fn();
  const { frames, image, value, rasters } = setup(false, undefined, adjust, undefined, gain);
  frames.sync(running([exposure("A", 1, { L: 20_000, R: 20_000 }, { trackLost: true })]));
  frames.receive("L", ...image(10, 20_000, 9));
  frames.receive("R", ...image(11, 20_000, 8));
  expect(value("A", "L")).toBe(9);
  expect(rasters).toEqual([]);
  expect(value("A", "R")).toBe(8);
  expect(adjust).not.toHaveBeenCalled();
  expect(gain).not.toHaveBeenCalled();
});
