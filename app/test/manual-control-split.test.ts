// Manual-control "split fovea" precedence — the pure per-eye override rule
// (app/modules/manual-control/split.ts): an override wins over the eye's
// angle, an un-dragged eye keeps following the shared target, a unified pair
// moves as one, and the UI flags.

import { describe, expect, it } from "vitest";
import type { Point2d } from "core/Geometry";
import type { PlannedMap } from "@lib/motion-calibration";
import { eyeTargets, splitFlags, unifiedSplit, withinReach } from "@modules/manual-control/split";
import type { SplitVolts } from "@modules/manual-control/contract";

const pos = (x: number, y: number) => ({ x, y });
const angles = { l: pos(0.1, 0.2), r: pos(0.3, 0.4) };

describe("manual-control split fovea", () => {
  it("starts unified: both eyes follow the angle pair as one", () => {
    const split = unifiedSplit();
    expect(split).toEqual({ l: null, r: null });
    expect(splitFlags(split)).toEqual({ l: false, r: false });
    expect(eyeTargets(angles, split)).toEqual([{ eye: "both", target: { angles: [angles.l, angles.r] } }]);
  });

  it("drag L: L follows its volts, R keeps its angle", () => {
    const split: SplitVolts = { l: pos(50, 60), r: null };
    expect(eyeTargets(angles, split)).toEqual([
      { eye: "L", target: { volts: pos(50, 60) } },
      { eye: "R", target: { angles: angles.r } },
    ]);
    expect(splitFlags(split)).toEqual({ l: true, r: false });
  });

  it("both eyes can be overridden at once", () => {
    const split: SplitVolts = { l: pos(50, 60), r: pos(-7, -8) };
    expect(eyeTargets(angles, split)).toEqual([
      { eye: "L", target: { volts: pos(50, 60) } },
      { eye: "R", target: { volts: pos(-7, -8) } },
    ]);
    expect(splitFlags(split)).toEqual({ l: true, r: true });
  });

  it("an override holds while the shared target moves", () => {
    const split: SplitVolts = { l: pos(50, 60), r: null };
    const moved = { l: pos(0.9, 0.9), r: pos(0.5, 0.5) };
    expect(eyeTargets(moved, split)).toEqual([
      { eye: "L", target: { volts: pos(50, 60) } },
      { eye: "R", target: { angles: moved.r } },
    ]);
  });

  /** A hundredth of a radian per volt, pointing 0.1 rad off at 0 V. */
  const map = { volts: (a: Point2d) => pos(100 * (a.x - 0.1), 100 * a.y), angle: (v: Point2d) => pos(v.x / 100 + 0.1, v.y / 100) } as PlannedMap;
  const planned = { L: map, R: map }, edges = { L: 9.93, R: 9.93 };

  it("cuts an eye steered in angles at the edge in the volts of its calibration", () => {
    const { held, short } = withinReach({ l: pos(0.3, 0), r: pos(0.19, 0) }, unifiedSplit(), planned, edges);
    expect(held).toEqual({ l: pos(9.93, 0), r: null });
    expect(short).toEqual({ L: expect.closeTo(0.3 - 0.1993, 9), R: null });
  });

  it("cuts an eye steered in volts at the edge as it is", () => {
    const { held } = withinReach({ l: pos(0, 0), r: pos(0, 0) }, { l: pos(12, -9.95), r: pos(-9.93, 3) }, planned, edges);
    expect(held).toEqual({ l: pos(9.93, -9.93), r: pos(-9.93, 3) });
  });
});
