// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { checkGains, foveaGains, RollingGains } from "@modules/multi-fovea/planner/gains";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";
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

function gainTarget(id: string, eyes: TargetDefinition["eyes"], left?: number, right = 0): TargetDefinition {
  return {
    id, label: id, eyes, enabled: true, distanceMm: null,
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
