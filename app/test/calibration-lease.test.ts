// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A calibration that cannot be loaded says why and gives its cameras back.

import { expect, it, vi } from "vitest";
import { ExtrinsicFitError, MIN_EXTRINSIC_SAMPLES, releasedOnThrow, requirePoses } from "@orchestrator/calibration";

const poses = (n: number) => Array.from({ length: n });
const leases = () => ({ L: { release: vi.fn() }, C: { release: vi.fn() }, R: { release: vi.fn() } });
const released = (l: ReturnType<typeof leases>) => Object.values(l).map(({ release }) => release.mock.calls.length);

it("too few poses for the cubic fit are named with their number", () => {
  expect(() => requirePoses([])).toThrow("No extrinsic data for regression");
  expect(() => requirePoses(poses(1))).toThrow(new ExtrinsicFitError("extrinsic dataset has 1 pose; >= 10 required for the cubic fit"));
  expect(() => requirePoses(poses(5))).toThrow(new ExtrinsicFitError("extrinsic dataset has 5 poses; >= 10 required for the cubic fit"));
  expect(() => requirePoses(poses(MIN_EXTRINSIC_SAMPLES - 1))).toThrow(ExtrinsicFitError);
  requirePoses(poses(MIN_EXTRINSIC_SAMPLES));
});

it("a load that throws releases all three cameras and passes its error on", async () => {
  const held = leases();
  await expect(releasedOnThrow(held, async () => { throw new Error("No extrinsic data"); })).rejects.toThrow("No extrinsic data");
  expect(released(held)).toEqual([1, 1, 1]);
});

it("a load that succeeds leaves them with its caller", async () => {
  const held = leases();
  expect(await releasedOnThrow(held, async () => "loaded")).toBe("loaded");
  expect(released(held)).toEqual([0, 0, 0]);
});
