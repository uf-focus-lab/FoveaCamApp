// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { exposureDetents, fromTrack, toTrack } from "@src/components/exposure-scale";
import { cameraOf, nextStop } from "@src/components/tile-menu";

describe("the camera of a tile", () => {
  it("is in the id of its pipe", () => {
    expect(cameraOf({ kind: "pipe", id: "camera/123/convert" })).toBe("123");
    expect(cameraOf({ kind: "pipe", id: "camera/123/undistort/fovea/2" })).toBe("123");
  });
  it("is none for a picture of several cameras, or of no pipe", () => {
    expect(cameraOf({ kind: "pipe", id: "stereo/composite" })).toBeNull();
    expect(cameraOf(undefined)).toBeNull();
  });
});

it("Up and Down go around the stops, and enter at either end", () => {
  expect([nextStop(3, -1, "ArrowDown"), nextStop(3, 2, "ArrowDown")]).toEqual([0, 0]);
  expect([nextStop(3, -1, "ArrowUp"), nextStop(3, 0, "ArrowUp"), nextStop(3, 2, "ArrowUp")]).toEqual([2, 2, 1]);
  expect([nextStop(3, 1, "ArrowLeft"), nextStop(0, -1, "ArrowDown")]).toEqual([null, null]);
});

describe("exposure on a slider", () => {
  it("snaps to flicker periods and decades in range, as whole µs", () => {
    expect(exposureDetents({ min: 100, max: 17_000 }).map(fromTrack).sort((a, b) => a - b))
      .toEqual([100, 1000, 8333, 10_000, 16_667]);
    expect(exposureDetents({ min: 5, max: 5 })).toEqual([]);
  });
  it("comes back from the track unchanged", () => {
    for (const us of [20, 137, 16_667, 29_999]) expect(fromTrack(toTrack(us))).toBe(us);
  });
});
