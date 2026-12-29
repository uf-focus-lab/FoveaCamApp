// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// When the vergence loop of Disparity Scope stops, what counts as progress, and what it says.

import { describe, expect, it, vi } from "vitest";
import {
  afterActivity, aimShort, clampDof, createConvergence, createTrackFollow, frozen, HELD, inFrame, lawOf, pairStatus, startFirst, trackerNews, trackerResultStale, ZERO_DOF,
} from "@modules/disparity-scope/steering";
import { disparity } from "@modules/disparity-scope/contract";

it("limits each quantity to its own range; the eyes never diverge", () => {
  const limit = { pan: 2, verge: 3, v_shift: 1 };
  expect(clampDof({ verge: 9, panX: 9, panY: -9, v_shift: -9 }, limit)).toEqual({ verge: 3, panX: 2, panY: -2, v_shift: -1 });
  expect(clampDof({ verge: -1, panX: -9, panY: 9, v_shift: 9 }, limit)).toEqual({ verge: 0, panX: -2, panY: 2, v_shift: 1 });
  expect(clampDof({ verge: 1, panX: 1, panY: 1, v_shift: 0.5 }, limit)).toEqual({ verge: 1, panX: 1, panY: 1, v_shift: 0.5 });
});

it("says how far each eye stops short of the loop's aim, by its own edge", () => {
  // A hundredth of a radian per volt.
  const map = { volts: ({ x, y }: { x: number; y: number }) => ({ x: 100 * x, y: 100 * y }), angle: ({ x, y }: { x: number; y: number }) => ({ x: x / 100, y: y / 100 }) };
  const short = (x: number, dof: object, L = 10, R = 10) => aimShort({ ray: { x, y: 0 }, dof: { ...ZERO_DOF, ...dof }, baselineMm: 200 }, { L: map, R: map }, { L, R });
  const degrees = (rad: number) => expect.closeTo(rad * 180 / Math.PI, 9);
  expect(short(0.05, {})).toEqual({ L: null, R: null });
  expect(short(0.1, { panX: 0.05 }, 10, 20)).toEqual({ L: degrees(0.05), R: null });
  expect(short(0, { v_shift: 0.12 })).toEqual({ L: degrees(0.02), R: degrees(0.02) });
  // A fixation at one baseline turns each eye by atan(1/2) towards the other.
  expect(short(0, { verge: 1 }, 40)).toEqual({ L: degrees(Math.atan(0.5) - 0.4), R: degrees(Math.atan(0.5) - 0.1) });
});

it("points no further than the edge of the frame", () => {
  const size = { width: 100, height: 50 };
  expect(inFrame({ x: 1e6, y: -5 }, size)).toEqual({ x: 100, y: 0 });
  expect(inFrame({ x: -3, y: 1e6 }, size)).toEqual({ x: 0, y: 50 });
  expect(inFrame({ x: 40, y: 30 }, size)).toEqual({ x: 40, y: 30 });
});

it("runs the first tracker that starts, and tries none after it", () => {
  const start = vi.fn((type: string) => { if (type !== "kcf") throw new Error(`no ${type}`); });
  expect(startFirst(["kcf", "hybrid"], start)).toEqual({ running: "kcf", faults: [] });
  expect(start).toHaveBeenCalledOnce();
  expect(startFirst(["hybrid", "kcf"], start)).toEqual({ running: "kcf", faults: [{ type: "hybrid", error: new Error("no hybrid") }] });
  expect(startFirst(["a", "b"], start)).toMatchObject({ running: null, faults: [{ type: "a" }, { type: "b" }] });
});

it("gives the law the operator's tuning, the lens and the limits", () => {
  const lens = { focal: { x: 900, y: 901 }, center: { x: 5, y: 6 } }, limits = { pan: 1 };
  const tuning = { ...disparity.state.tuning, pan: 0.2, depth: 0.3, v_shift: 0.4, min_score: 0.25 };
  expect(lawOf({ undistort: lens, tuning, baselineMm: 200, limits }))
    .toEqual({ lens, baselineMm: 200, share: { pan: 0.2, verge: 0.3, v_shift: 0.4 }, limits, minScore: 0.25 });
  expect(lawOf({ undistort: null, tuning, baselineMm: 200, limits }).lens).toBeUndefined();
});

it("puts a tuning in the ranges the loop takes, and leaves the rest", () => {
  const { state, normalise } = disparity, asked = (change: object) => normalise!({ ...state, tuning: { ...state.tuning, ...change } }, state).tuning;
  expect(asked({ pan: 5, expand_x: 0 })).toEqual({ ...state.tuning, pan: 0.6, expand_x: 1 });
  expect(asked({ timeout: -7 })).toEqual({ ...state.tuning, timeout: -1 });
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

it("hears of its tracker only while it follows that run, a loss at once and each sight once", () => {
  const track = { follow: 2, lost: false, tracking: true, results: 8 }, t = { following: true, run: 2, seen: 7 };
  expect(trackerNews(track, t)).toBe("found");
  expect(trackerNews(track, { ...t, seen: 8 })).toBeNull();
  expect(trackerNews({ ...track, tracking: false }, t)).toBeNull();
  expect(trackerNews({ ...track, lost: true, tracking: false }, { ...t, seen: 8 })).toBe("lost");
  for (const other of [{ ...t, run: 3 }, { ...t, following: false }]) {
    expect(trackerNews(track, other)).toBeNull();
    expect(trackerNews({ ...track, lost: true }, other)).toBeNull();
  }
});

describe("following the tracks", () => {
  function setup(takes: boolean, energized: Promise<boolean> | null = null) {
    const t = { takes, steerable: true, halted: false, follow: vi.fn(() => t.takes) };
    return Object.assign(t, { tracks: createTrackFollow({ halted: () => t.halted, steerable: () => t.steerable && !(t.halted = false), follow: t.follow, energized: () => energized }) });
  }
  const turn = () => new Promise(resolve => setTimeout(resolve));

  it("is asked for once when it is taken, and never before the start", () => {
    const { tracks, follow } = setup(true);
    tracks.again();
    expect(follow).not.toHaveBeenCalled();
    tracks.start();
    tracks.again();
    expect(follow).toHaveBeenCalledOnce();
  });

  it("refused is tried again once the drivers are on, and on every steer until taken", async () => {
    const t = setup(false, Promise.resolve(true));
    t.tracks.start();
    await turn();
    expect(t.follow).toHaveBeenCalledTimes(2);
    t.tracks.command();
    t.takes = true;
    t.tracks.command();
    t.tracks.again();
    expect(t.follow).toHaveBeenCalledTimes(4);
  });

  it("is not tried by itself after a halt, a new lease, or drivers that stayed off", async () => {
    for (const energized of [async () => false, async () => { throw new Error("off"); }]) {
      const { tracks, follow } = setup(false, energized());
      tracks.start();
      await turn();
      expect(follow).toHaveBeenCalledOnce();
    }
  });

  it("taken by a steer meanwhile is not asked for again when the drivers come on", async () => {
    const t = setup(false, Promise.resolve(true));
    t.tracks.start();
    t.takes = true;
    t.tracks.command();
    await turn();
    expect(t.follow).toHaveBeenCalledTimes(2);
  });

  it("after a halt starts with the next steer that may move, and after the end not at all", () => {
    const t = setup(true);
    t.tracks.start();
    t.tracks.halted();
    t.halted = true;
    t.steerable = false;
    t.tracks.command();
    t.steerable = true;
    t.tracks.again();
    t.tracks.start(); // a new calibration
    expect(t.follow).toHaveBeenCalledOnce();
    expect(t.halted).toBe(true);
    t.tracks.command();
    expect(t.follow).toHaveBeenCalledTimes(2);
    t.tracks.halted();
    t.tracks.end();
    t.tracks.command();
    expect(t.follow).toHaveBeenCalledTimes(2);
  });
});
