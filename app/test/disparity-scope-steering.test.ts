// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// When the vergence loop of Disparity Scope stops, what counts as progress, and what it says.

import { describe, expect, it } from "vitest";
import {
  afterActivity, clampDof, createConvergence, frozen, HELD, pairStatus, trackerResultStale, ZERO_DOF,
} from "@modules/disparity-scope/steering";

it("limits each quantity to its own range; the eyes never diverge", () => {
  const limit = { pan: 2, verge: 3, v_shift: 1 };
  expect(clampDof({ verge: 9, panX: 9, panY: -9, v_shift: -9 }, limit)).toEqual({ verge: 3, panX: 2, panY: -2, v_shift: -1 });
  expect(clampDof({ verge: -1, panX: -9, panY: 9, v_shift: 9 }, limit)).toEqual({ verge: 0, panX: -2, panY: 2, v_shift: 1 });
  expect(clampDof({ verge: 1, panX: 1, panY: 1, v_shift: 0.5 }, limit)).toEqual({ verge: 1, panX: 1, panY: 1, v_shift: 0.5 });
});

it("a tracker is stale past its deadline, and with an age that cannot be", () => {
  expect([0, 150, 151, -1, NaN].map(age => trackerResultStale(age))).toEqual([false, false, true, true, true]);
});

describe("the freeze window", () => {
  const at = (change: object = {}) => frozen({ timeout: 100, windowStart: 1_000, tracking: false, now: 1_100, ...change });

  it("ends the corrections once the timeout is over; 0 never does", () => {
    expect(at()).toBe(false);
    expect(at({ now: 1_101 })).toBe(true);
    expect(at({ now: 1e9, timeout: 0 })).toBe(false);
  });

  it("does not run out while a tracker follows, but a hold and the off switch stand", () => {
    expect(at({ now: 1e9, tracking: true })).toBe(false);
    expect(at({ tracking: true, windowStart: HELD })).toBe(true);
    expect(at({ tracking: true, timeout: -1 })).toBe(true);
    expect(at({ timeout: 0, windowStart: HELD })).toBe(true);
  });

  it("starts again on activity, which ends no hold", () => {
    expect(afterActivity(1_000, 2_000)).toBe(2_000);
    expect(afterActivity(HELD, 2_000)).toBe(HELD);
  });
});

describe("progress", () => {
  const pair = (verge: number, set = 1) => ({ set, error: { ...ZERO_DOF, verge } });

  it("is an error clearly under the least one yet", () => {
    const { nearer } = createConvergence();
    expect([1, 0.96, 0.9, 0.95, 0.86, 0.85].map(e => nearer(pair(e)))).toEqual([true, false, true, false, false, true]);
    expect(nearer({ set: 1, error: null })).toBe(false);
  });

  it("starts anew with the operator's next write, and after a restart", () => {
    const c = createConvergence();
    c.nearer(pair(0.1));
    expect(c.nearer(pair(2, 2))).toBe(true);
    expect(c.nearer(pair(3, 2))).toBe(false);
    c.restart();
    expect(c.nearer(pair(3, 2))).toBe(true);
  });

  it("weighs all four quantities", () => {
    const { nearer } = createConvergence();
    nearer({ set: 1, error: { verge: 1, panX: 1, panY: 1, v_shift: 1 } });
    expect(nearer({ set: 1, error: { verge: 0, panX: 0, panY: 0, v_shift: 1.95 } })).toBe(false);
    expect(nearer({ set: 1, error: { verge: 0, panX: 0, panY: 0, v_shift: 1.85 } })).toBe(true);
  });
});

it.each([
  ["no calibration", { calibrated: false, manual: true }, {}],
  ["manual", { manual: true, timeout: -1 }, {}],
  ["auto off", { timeout: -1, windowStart: HELD, frozen: true }, {}],
  ["held", { windowStart: HELD, frozen: true }, {}],
  ["held · following", { windowStart: HELD, trackerActive: true, frozen: true }, {}],
  ["frozen", { frozen: true }, { verdict: "not following" }],
  ["mirrors not following", {}, { verdict: "not following", settled: true }],
  ["low score", {}, { verdict: "low score", settled: true }],
  ["ambiguous", {}, { verdict: "ambiguous" }],
  ["locked", {}, { settled: true }],
  ["hunting", {}, {}],
] as const)("says %s", (text, state, result) => {
  expect(pairStatus({ verdict: "stepped", settled: false, ...result },
    { calibrated: true, manual: false, timeout: 100, windowStart: 0, trackerActive: false, frozen: false, ...state })).toBe(text);
});
