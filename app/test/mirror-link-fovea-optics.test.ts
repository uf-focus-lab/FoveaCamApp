// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Which calibration gives each fovea its field of view, and what is told when none does.

import { expect, it, vi } from "vitest";

vi.mock("@orchestrator/graph-nodes", () => ({
  sizeOf: ({ size }: { size: object | null }) => {
    if (!size) throw new Error("device lost");
    return size;
  },
}));
import { foveaOptics } from "@modules/mirror-link/fovea-optics";

const FOCAL = 120, SIZE = { width: 64, height: 48 };
/** The field of view of `px` pixels behind `focal`. */
const across = (px: number, focal: number) => 2 * Math.atan(px / (2 * focal));

function triple({ zoom = [2, 3] as (number | null)[], override = null as number | null, wide = true, size = SIZE as object | null } = {}) {
  const lens = {
    focal: { x: FOCAL, y: FOCAL }, center: { x: 32, y: 24 }, sensor_size: SIZE,
    position: (angles: { x: number; y: number }[]) => angles.map(({ x, y }) => ({ x: 32 + x * FOCAL, y: 24 + y * FOCAL })),
  };
  return {
    undistort: wide ? lens : null, magnification: { L: zoom[0], R: zoom[1] }, zoomOverride: override,
    leases: { L: { camera: { size } }, R: { camera: { size } } },
  } as unknown as Parameters<typeof foveaOptics>[0];
}
const own = (x: number, y: number) => ({ fov: { x, y } }) as unknown as Parameters<typeof foveaOptics>[2];
const NOTHING = { fov: { x: NaN, y: NaN }, focalPx: null };

it("takes the wide camera's, magnified as each fovea was measured", () => {
  for (const [side, focal] of [["L", 240], ["R", 360]] as const) {
    const { fov, focalPx } = foveaOptics(triple(), side, null);
    expect(focalPx).toBe(focal);
    expect(fov.x).toBeCloseTo(across(64, focal));
    expect(fov.y).toBeCloseTo(across(48, focal));
  }
});

it("prefers the fovea's own lens, axis by axis", () => {
  const { fov, focalPx } = foveaOptics(triple(), "L", own(0.2, NaN));
  expect(fov.x).toBe(0.2);
  expect(fov.y).toBeCloseTo(across(48, 240));
  expect(focalPx).toBe(240);
  expect(foveaOptics(triple({ wide: false }), "R", own(0.2, 0.1))).toEqual({ fov: { x: 0.2, y: 0.1 }, focalPx: null });
});

it("a zoom set by hand goes before the measured one; no zoom is never taken for 1", () => {
  expect(foveaOptics(triple({ override: 4 }), "R", null).focalPx).toBe(480);
  expect(foveaOptics(triple({ zoom: [null, null], override: 2 }), "L", null).focalPx).toBe(240);
  expect(foveaOptics(triple({ zoom: [null, null] }), "L", null)).toEqual(NOTHING);
});

it("a camera that does not tell its size leaves only the fovea's own lens", () => {
  expect(foveaOptics(triple({ size: null }), "L", null)).toEqual(NOTHING);
  expect(foveaOptics(triple({ size: null }), "L", own(0.2, 0.1)).fov).toEqual({ x: 0.2, y: 0.1 });
});
