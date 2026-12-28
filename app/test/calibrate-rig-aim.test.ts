// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Where each mirror points on the display, from the wide camera's view of it.

import { describe, expect, it } from "vitest";
import type { Point2d } from "core/Geometry";
import { aimAt, ownAngle, panelPose, pointAt, repeats, type EyeSteering, type Panel } from "@modules/calibrate-rig/aim";

const { atan, cos, sin } = Math;
const BASELINE = 200, HALF = [300, 170] as const, NONE = { x: 0, y: 0 };
const FACING: Panel = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 2000] };
const TURNED: Panel = { R: [cos(0.3), 0, sin(0.3), 0, 1, 0, -sin(0.3), 0, cos(0.3)], t: [40, -25, 1800] };
/** 1000 V per rad, 85 V at most. */
const steering: EyeSteering = { toVolts: ({ x, y }) => ({ x: 1000 * x, y: 1000 * y }), toAngle: ({ x, y }) => ({ x: x / 1000, y: y / 1000 }), reachVolts: 85 };

function expectPoint(got: Point2d, want: Point2d, digits: number) {
  expect(got.x).toBeCloseTo(want.x, digits);
  expect(got.y).toBeCloseTo(want.y, digits);
}

it("finds how the display stands from dots the wide camera saw on it", () => {
  const { R, t } = TURNED;
  const dots = [-250, -90, 60, 270].flatMap(x => [-150, 20, 140].flatMap(y => {
    const [X, Y, Z] = [0, 3, 6].map((row, i) => R[row]! * x + R[row + 1]! * y + t[i]!);
    return [x, y, X! / Z!, Y! / Z!];
  }));
  const pose = panelPose(Float64Array.from(dots));
  pose.t.forEach((v, i) => expect(v).toBeCloseTo(t[i]!, 3));
  pose.R.forEach((v, i) => expect(v).toBeCloseTo(R[i]!, 6));
});

describe("an eye's own angle", () => {
  it("is taken from its pivot, half a baseline to its side", () => {
    expectPoint(ownAngle(FACING, "L", BASELINE, NONE), { x: atan(100 / 2000), y: 0 }, 12);
    expectPoint(ownAngle(FACING, "R", BASELINE, NONE), { x: -atan(100 / 2000), y: 0 }, 12);
    expectPoint(ownAngle(FACING, "R", BASELINE, { x: 100, y: 50 }), { x: 0, y: atan(50 / 2000) }, 12);
  });

  it.each(["L", "R"] as const)("leads back to the display point it came from, %s", eye => {
    for (const panel of [FACING, TURNED]) for (const point of [NONE, { x: 210, y: -120 }, { x: -260, y: 90 }])
      expectPoint(pointAt(panel, eye, BASELINE, ownAngle(panel, eye, BASELINE, point)), point, 8);
  });
});

describe("an aim", () => {
  it("asks for the angle less what the eye was found to look beside its calibration", () => {
    const point = { x: 60, y: 40 }, error = { x: 0.002, y: -0.001 }, own = ownAngle(FACING, "L", BASELINE, point);
    const aim = aimAt(FACING, "L", BASELINE, HALF, point, error, steering)!;
    expect(aim.at).toBe(point);
    expectPoint(aim.volts, { x: 1000 * (own.x - 0.002), y: 1000 * (own.y + 0.001) }, 9);
  });

  it("past the mirror's travel stops at its edge and says where that is on the display", () => {
    const aim = aimAt(FACING, "L", BASELINE, HALF, { x: 200, y: 0 }, NONE, steering)!;
    expect(aim.volts).toEqual({ x: 85, y: 0 });
    expectPoint(aim.at, { x: 2000 * Math.tan(0.085) - 100, y: 0 }, 8);
  });

  it("is none when the edge of the travel misses the display", () => {
    expect(aimAt({ ...FACING, t: [600, 0, 2000] }, "L", BASELINE, HALF, NONE, NONE, steering)).toBeNull();
    expect(aimAt({ ...FACING, t: [0, 500, 2000] }, "L", BASELINE, HALF, NONE, NONE, steering)).toBeNull();
  });

  it("repeats another within 8 V", () => {
    const aim = (x: number, y: number) => ({ volts: { x, y }, at: NONE });
    expect(repeats(aim(10, 0), [null, aim(15, 6)])).toBe(true);
    expect(repeats(aim(10, 0), [null, aim(15, 7)])).toBe(false);
    expect(repeats(aim(10, 0), [])).toBe(false);
  });
});
