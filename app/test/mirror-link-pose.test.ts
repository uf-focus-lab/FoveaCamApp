// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Who aims the idle mirrors, and with what.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Point2d } from "core/Geometry";
import type { MotionSession } from "@orchestrator/motion-session";

const calls: unknown[][] = [];
vi.mock("@orchestrator/vergence-tracks", () => ({
  TRACK: { L: 1, R: 2 },
  restTracks: (_lease: unknown, rest: { ray: unknown }) => void calls.push(["restTracks", rest.ray]),
}));
import { createPose, type PoseDeps } from "@modules/mirror-link/pose";

beforeEach(() => void (calls.length = 0));

/** An angle is a hundredth of its volts. */
const PLANNED = { volts: ({ x, y }: Point2d) => ({ x: x * 100, y: y * 100 }), angle: ({ x, y }: Point2d) => ({ x: x / 100, y: y / 100 }) };

function make({ refuses, short, angle = PLANNED.angle, halted = false, aimable = true, ...is }: { refuses?: string; short?: Record<"L" | "R", Point2d>; angle?: typeof PLANNED.angle; halted?: boolean; aimable?: boolean; looping?: boolean; engaged?: boolean; scanning?: boolean } = {}) {
  const motion = {
    lease: { shortfall: short }, halted, aimable,
    follow: (eye: string, target: { angles?: unknown }) => { calls.push(["follow", eye, Array.isArray(target.angles) ? "each" : target.angles ? "one" : "track"]); return eye !== refuses; },
  } as unknown as MotionSession;
  const conv = { A2V: { L: PLANNED.volts, R: PLANNED.volts } };
  return createPose({
    idle: { send: (_eyes, _still, follow) => follow() },
    s: { state: { verge: 0, shift: 0, baseline: 200 } } as unknown as PoseDeps["s"],
    triple: () => ({ conv, planned: { L: { ...PLANNED, angle }, R: PLANNED } }) as unknown as ReturnType<PoseDeps["triple"]>,
    motion: () => motion,
    engaged: () => !!is.engaged, looping: () => !!is.looping, scanning: () => !!is.scanning,
  });
}

describe("the idle aim", () => {
  it("is one direction for both eyes, and each eye's own angles once an eye is trimmed", () => {
    const pose = make();
    pose.aim();
    pose.eyeTrim.R = { x: .01, y: 0 };
    pose.aim();
    expect(calls).toEqual([["follow", "both", "one"], ["follow", "both", "each"]]);
  });

  it("goes to the loop's tracks once, and again only if an eye refused its track", () => {
    const pose = make({ looping: true });
    pose.aim();
    pose.aim();
    expect(calls).toEqual([["restTracks", { x: 0, y: 0 }], ["follow", "L", "track"], ["follow", "R", "track"]]);
    const refused = make({ looping: true, refuses: "R" });
    refused.aim();
    expect(refused.tracked).toBe(false);
  });

  it("sends nothing while a scan flies or after a halt, nor a track before it can be aimed", () => {
    make({ scanning: true }).aim();
    make({ halted: true }).aim();
    make({ looping: true, aimable: false }).aim();
    expect(calls).toEqual([]);
  });
});

it("stands an idle eye that falls short at its edge, the other one on its aim", () => {
  const short = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } }, pose = make({ short });
  pose.targetAngle = { x: .3, y: .1 };
  expect(pose.isShort()).toBe(false);
  expect(pose.standingAngles()).toEqual(pose.centerAngles());
  short.L.x = 5;
  expect(pose.isShort()).toBe(true);
  expect(pose.standingAngles()).toEqual({ l: { x: expect.closeTo(.25, 9), y: expect.closeTo(.1, 9) }, r: pose.centerAngles().r });
});

it("states the lane's own volts at the edge, whatever its angle converts back to", () => {
  const pose = make({ short: { L: { x: 5, y: 0 }, R: { x: 0, y: 0 } }, angle: ({ x, y }) => ({ x: x / 100 + .01, y: y / 100 }) });
  pose.targetAngle = { x: .3, y: 0 };
  expect(pose.standingVolts()).toEqual({ l: { x: expect.closeTo(25, 9), y: expect.closeTo(0, 9) }, r: { x: expect.closeTo(30, 9), y: expect.closeTo(0, 9) } });
  expect(pose.standingAngles().l.x).toBeCloseTo(.26, 9);
});

it("says in degrees how far short an eye stops of its own aim", () => {
  const pose = make();
  pose.targetAngle = { x: .3, y: 0 };
  expect(pose.shortOf({ L: { x: 5, y: 0 }, R: { x: 0, y: 0 } })).toEqual({ L: expect.closeTo(.05 * 180 / Math.PI, 9), R: null });
});

describe("the scan center", () => {
  it("adds the loop's pan while it is engaged, and an eye's trim to that eye only", () => {
    const pose = make({ engaged: true });
    pose.targetAngle = { x: .1, y: .2 };
    pose.dof = { pan: { x: .01, y: 0 }, verge: 0, v_shift: 0 };
    expect(pose.scanCenterAngle()).toEqual({ x: .11, y: .2 });
    const { l, r } = pose.centerAngles();
    pose.eyeTrim.L = { x: .05, y: 0 };
    expect(pose.eyeCenter("L").x).toBeCloseTo(l.x + .05, 12);
    expect(pose.eyeCenter("R")).toEqual(r);
  });
});
