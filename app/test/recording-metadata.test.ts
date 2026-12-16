// A recorded manual-control fovea frame carries the commanded voltage at
// arrival with its mirror angle and homography.

import { describe, expect, it } from "vitest";
import { foveaFrameExtras } from "@modules/manual-control/recording";
import type { Mat } from "core/Vision";
import type { Pos } from "@lib/controller-codec";

// A minimal 3×3 identity homography that `matToArray` can walk (shape/channels
// + indexable), standing in for a real `A2H` Mat.
const H = Object.assign([1, 0, 0, 0, 1, 0, 0, 0, 1], {
  shape: [3, 3],
  channels: 1,
}) as unknown as Mat<Float64Array>;

const conv = {
  V2A: { L: (v: Pos) => ({ x: v.x / 10, y: v.y / 10 }), R: (v: Pos) => v },
  A2H: { L: () => H, R: () => H },
} as unknown as Parameters<typeof foveaFrameExtras>[0];

describe("recorded fovea frame metadata", () => {
  it("records a live snapshot with angle and homography", () => {
    const meta = foveaFrameExtras(conv, "L", { x: 2, y: 3 });
    expect(meta["volt.source"]).toBe("live-snapshot");
    expect(meta).not.toHaveProperty("frame_id");
    expect(meta.volt).toEqual({ x: 2, y: 3 });
    expect(meta["volt.unit"]).toBe("volt");
    expect(meta.angle).toEqual({ x: 0.2, y: 0.3 });
    expect(meta["angle.unit"]).toBe("radian");
    expect(Array.isArray(meta.affine)).toBe(true);
  });
});
