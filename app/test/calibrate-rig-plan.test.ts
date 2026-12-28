// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Where a calibration run sends the platform, and the exposure it asks for.

import { describe, expect, it } from "vitest";
import { capturePlan, poseGrid } from "@modules/calibrate-rig/capture-plan";
import { nextExposure } from "@modules/calibrate-rig/looks";

describe("the plan", () => {
  it("walks full motor steps within the platform's limits and ends where it began", () => {
    const grid = poseGrid({ pan: [-45, 5], tilt: [-30, 30] }, 7);
    expect(grid.at(-1)).toEqual(grid[0]);
    for (const { pan, tilt } of grid) {
      expect(Math.abs(pan / 1.2 - Math.round(pan / 1.2))).toBeLessThan(1e-9);
      expect(pan).toBeLessThanOrEqual(5);
      expect(Math.abs(tilt)).toBeLessThanOrEqual(8.41);
    }
    expect(poseGrid(null, 7)).toHaveLength(50);
  });

  it("asks the operator for what each placement needs", () => {
    expect(capturePlan({ platform: true, limits: null, placements: 3 }).map(p => [p.before, p.poses.length, p.bloom])).toEqual([[null, 50, [0, 24, 49]], ["move_display", 50, []], ["turn_display", 10, []]]);
    expect(capturePlan({ platform: false, limits: null, placements: 2 }).map(p => [p.before, p.poses.length, p.bloom])).toEqual([[null, 1, [0]], ["tilt_display", 1, []]]);
  });
});

describe("the exposure", () => {
  const seen = (peak: number, fault: null | "overexposed" = null) => ({ fault, dots: { ids: new Int32Array(1), xy: new Float64Array(2), shift: new Float64Array(2), sigma: new Float32Array(1), peak: new Float32Array([peak]) } });
  const none = { fault: "no_target" as const, dots: { ids: new Int32Array(), xy: new Float64Array(), shift: new Float64Array(), sigma: new Float32Array(), peak: new Float32Array() } };
  const gain = { min: 0, max: 24 };

  it("prefers time over gain, in even refreshes", () => {
    expect(nextExposure({ refreshes: 2, gainDb: 0 }, seen(0.65), gain)).toBe("keep");
    expect(nextExposure({ refreshes: 2, gainDb: 0 }, seen(0.2), gain)).toEqual({ refreshes: 6, gainDb: expect.closeTo(0.7, 0) });
    expect(nextExposure({ refreshes: 6, gainDb: 24 }, none, gain)).toBe("keep");
  });

  it("tells when only the display can make it darker", () => {
    expect(nextExposure({ refreshes: 6, gainDb: 0 }, seen(1, "overexposed"), gain)).toEqual({ refreshes: 2, gainDb: expect.closeTo(1.6, 1) });
    expect(nextExposure({ refreshes: 2, gainDb: 0 }, seen(1, "overexposed"), gain)).toBe("too_bright");
  });
});
