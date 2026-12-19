// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { aimMirrors } from "@modules/calibrate-dynamics/aim";
import type { AimView } from "@modules/calibrate-dynamics/procedure";
import type { Rig } from "@modules/calibrate-dynamics/rig";
import { NEUTRAL, type LiveSettings, type VoltagePair } from "@modules/calibrate-dynamics/study";

const view = (spot: { x: number; y: number } | null, inside = false) =>
  ({ width: 1440, height: 1080, scale: 1, tolerancePx: 54, spot, candidates: [], faint: null, level: 0.5, edge: null,
     rejection: spot ? null : "none", inside, stable: 0 }) as AimView;

function rig(searched: (number | null)[]) {
  return {
    aimPose(_wide: unknown, range: number | null) {
      searched.push(range);
      return { left: { x: 40, y: 15 }, right: { x: -40, y: 15 } };
    },
    refineAim: (_eye: string, held: { x: number; y: number }) => ({ x: held.x + 1, y: held.y + 1 }),
  } as unknown as Rig;
}

const settings = { eye: "both" } as LiveSettings;

describe("aimMirrors", () => {
  it("refines from neutral without a wide-ray search when both foveas already see the LED", async () => {
    const searched: (number | null)[] = [];
    const poses: VoltagePair[] = [];
    await aimMirrors(rig(searched), { x: 720, y: 540 }, settings, 200, async pose => {
      poses.push(pose);
      const inside = poses.length > 3;
      return { L: view({ x: 1100, y: 940 }, inside), R: view({ x: 150, y: 925 }, inside) };
    });
    // Only the infinity pose, for each eye's need; no search.
    expect(searched).toEqual([null]);
    expect(poses.slice(0, 3)).toEqual([NEUTRAL, NEUTRAL, { left: { x: 1, y: 1 }, right: { x: 1, y: 1 } }]);
  });

  it("searches only for the fovea that cannot see the LED at neutral", async () => {
    const searched: (number | null)[] = [];
    const poses: VoltagePair[] = [];
    await aimMirrors(rig(searched), { x: 720, y: 540 }, settings, 200, async pose => {
      poses.push(pose);
      return { L: view({ x: 1100, y: 940 }), R: view(poses.length > 1 ? { x: 700, y: 500 } : null) };
    });
    expect(searched).toHaveLength(11);
    expect(poses[1]).toEqual({ left: NEUTRAL.left, right: { x: -40, y: 15 } });
  });
});
