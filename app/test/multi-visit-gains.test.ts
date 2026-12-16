// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { checkGains, foveaGains, RollingGains } from "@modules/multi-fovea/planner/gains";
import type { Target, TargetDefinition } from "@modules/multi-fovea/planner/targets";
import type { CameraLease } from "@orchestrator/registry";

function mockCamera(initialGain: number, initialAuto = false) {
  const writes: Array<number | string> = [];
  let gain = initialGain;
  let mode = initialAuto ? "Continuous" : "Off";
  const camera = {
    gain_available: true,
    gain_range: { min: 0, max: 20 },
    gain_auto_available: true,
    get gain() { return gain; },
    set gain(value: number) {
      if (mode !== "Off") throw new Error("Manual gain write while automatic gain is active");
      gain = value;
      writes.push(value);
    },
    get gain_auto() { return mode; },
    set gain_auto(value: string) {
      mode = value;
      writes.push(value);
    },
  };
  return { lease: { camera, reconfigure: async (fn: () => void) => fn() } as unknown as CameraLease, writes };
}

type Editable = TargetDefinition & Pick<Target, "revision" | "enabledSince" | "generation">;

function gainTarget(id: string, eyes: TargetDefinition["eyes"], left?: number, right = 0): Editable {
  return {
    id, label: id, eyes, enabled: true, distanceMm: null, revision: 1, enabledSince: 1, generation: 1,
    camera: left === undefined ? undefined : { linked: false, L: { gainDb: left }, R: { gainDb: right } },
    location: { kind: "fixed", angle: { x: 0, y: 0 } },
    program: { kind: "object", exposureUs: 2_000 },
  };
}

it("sets independent physical minima for enabled assigned eyes and snapshots the residual per visit", async () => {
  const left = mockCamera(4, true);
  const right = mockCamera(8);
  const leases = { L: left.lease, R: right.lease };
  const limits = foveaGains(leases);
  const gains = new RollingGains(leases, limits);
  const defaultLeft = gainTarget("default left", "L");
  const stereo = gainTarget("stereo", "stereo", 12, 13);
  const rightOnly = gainTarget("right", "R", 0, 11);
  const disabled = { ...gainTarget("disabled", "stereo", 0, 0), enabled: false };
  const targets = [defaultLeft, stereo, rightOnly, disabled];
  const minimum = gains.minimum(targets);
  expect(minimum).toEqual({ L: 4, R: 11 });
  expect(() => checkGains(gainTarget("invalid", "R", 0, 21), limits)).toThrow("R gain outside camera range");
  await gains.apply(minimum);
  const plannedGain = gains.forVisit(stereo);
  expect(plannedGain).toEqual({
    L: { requestedGainDb: 12, physicalGainDb: 4, digitalGainDb: 8 },
    R: { requestedGainDb: 13, physicalGainDb: 11, digitalGainDb: 2 },
  });
  await gains.apply(gains.minimum(targets));
  expect(left.writes).toEqual(["Off"]);
  expect(right.writes).toEqual([11]);

  // Editing a non-minimum affects future digital gain without a camera write.
  const edit = gainTarget("stereo", "stereo", 19, 16);
  expect(gains.needsUpdate(gains.minimum([defaultLeft, edit, rightOnly]))).toBe(false);
  expect(gains.forVisit(edit).L?.digitalGainDb).toBe(15);

  // Disabling the lowest left target changes only that eye's physical gain.
  const next = gains.minimum([edit, rightOnly]);
  expect(gains.needsUpdate(next)).toBe(true);
  await gains.apply(next);
  expect(left.writes).toEqual(["Off", 19]);
  expect(right.writes).toEqual([11]);
  expect(gains.forVisit(edit).L?.digitalGainDb).toBe(0);
  expect(plannedGain.L).toEqual({ requestedGainDb: 12, physicalGainDb: 4, digitalGainDb: 8 });
});

it("pins automatic targets to the physical floor and learns only later visits' digital gain", async () => {
  const left = mockCamera(4, true);
  const right = mockCamera(8);
  const leases = { L: left.lease, R: right.lease };
  const gains = new RollingGains(leases, foveaGains(leases));
  const auto = gainTarget("auto", "L", 12);
  auto.camera!.L.autoGain = true;
  const min = gains.minimum([auto, gainTarget("manual", "L", 5)]);
  expect(min).toEqual({ L: 0 });
  await gains.apply(min);
  const first = gains.forVisit(auto).L!;
  expect(first).toEqual({ requestedGainDb: 0, physicalGainDb: 0, digitalGainDb: 0, auto: true });
  expect(gains.observe(auto, "L", 10_000, first, 0.35)).toBe(true);
  expect(gains.observe(auto, "L", 9_000, first, 0.01)).toBe(false);
  expect(gains.forVisit(auto).L?.digitalGainDb).toBeCloseTo(20 * Math.log10(2));
  expect(left.writes).toEqual(["Off", 0]);
  expect(first.digitalGainDb).toBe(0);
});

it("keeps a learned automatic gain across edits of the same target and forgets it on removal or re-enable", async () => {
  const left = mockCamera(4);
  const right = mockCamera(8);
  const leases = { L: left.lease, R: right.lease };
  const gains = new RollingGains(leases, foveaGains(leases));
  const auto = gainTarget("auto", "L", 12);
  auto.camera!.L.autoGain = true;
  await gains.apply(gains.minimum([auto]));
  expect(gains.observe(auto, "L", 10_000, gains.forVisit(auto).L!, 0.35)).toBe(true);
  const learned = gains.forVisit(auto).L!.requestedGainDb;
  expect(learned).toBeCloseTo(20 * Math.log10(2));

  const edited = { ...auto, revision: 2, program: { kind: "object" as const, exposureUs: 3_000 } };
  expect(gains.minimum([edited])).toEqual({ L: 0 });
  expect(gains.forVisit(edited).L!.requestedGainDb).toBe(learned);

  const reenabled = { ...edited, revision: 4, enabledSince: 4 };
  expect(gains.forVisit(reenabled).L!.requestedGainDb).toBe(0);

  gains.minimum([]);
  expect(gains.forVisit(edited).L!.requestedGainDb).toBe(0);
});

it("honours a manual gain after auto and relearns when auto returns", async () => {
  const left = mockCamera(4);
  const right = mockCamera(8);
  const leases = { L: left.lease, R: right.lease };
  const gains = new RollingGains(leases, foveaGains(leases));
  const auto = gainTarget("auto", "L", 12);
  auto.camera!.L.autoGain = true;
  await gains.apply(gains.minimum([auto]));
  expect(gains.observe(auto, "L", 10_000, gains.forVisit(auto).L!, 0.35)).toBe(true);

  const manual = { ...auto, revision: 2, camera: { ...auto.camera!, L: { gainDb: 5 } } };
  await gains.apply(gains.minimum([manual]));
  expect(gains.forVisit(manual).L).toMatchObject({ requestedGainDb: 5, digitalGainDb: 0 });

  const again = { ...manual, revision: 3, camera: { ...manual.camera, L: { gainDb: 5, autoGain: true } } };
  expect(gains.minimum([again])).toEqual({ L: 0 });
  expect(gains.forVisit(again).L!.requestedGainDb).toBe(0);
});
