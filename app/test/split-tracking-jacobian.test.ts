// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The split-tracking px→angle Jacobian (jacobian.ts): the pinhole focal maps a
// pixel error to the eye's own angle; the planner maps angles to volts.

import { describe, it, expect } from "vitest";
import { eyeJInv } from "@modules/split-tracking/jacobian";

describe("eyeJInv", () => {
  const focal = { x: 800, y: 600 }; // px per radian

  it("is rad-per-px = 1 / focal on the diagonal", () => {
    expect(eyeJInv({ focal })).toEqual([1 / 800, 0, 0, 1 / 600]);
  });

  it("flips sign with the rig-tunable per-axis sign", () => {
    const [a, , , d] = eyeJInv({ focal, signX: -1, signY: -1 });
    expect(a).toBeCloseTo(-1 / 800, 12);
    expect(d).toBeCloseTo(-1 / 600, 12);
  });

  it("returns a zero matrix for a degenerate (zero / non-finite) focal", () => {
    expect(eyeJInv({ focal: { x: 0, y: 600 } })).toEqual([0, 0, 0, 0]);
    expect(eyeJInv({ focal: { x: NaN, y: 600 } })).toEqual([0, 0, 0, 0]);
  });
});
