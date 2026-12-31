import { expect, it } from "vitest";
import { warpedFrame } from "@modules/calibrate-distortion/homography";

const size = { width: 40, height: 30 };

it("leaves the frame where the identity puts it, and moves it by the last column", () => {
  expect(warpedFrame([1, 0, 0, 0, 1, 0, 0, 0, 1], size)).toEqual([{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }]);
  expect(warpedFrame([1, 0, 12, 0, 1, -8, 0, 0, 1], size)![2]).toEqual({ x: 52, y: 22 });
});

it("divides by the third row, and draws nothing with a corner behind the picture", () => {
  expect(warpedFrame([1, 0, 0, 0, 1, 0, 0.025, 0, 1], size)![1]).toEqual({ x: 20, y: 0 });
  expect(warpedFrame([1, 0, 0, 0, 1, 0, -0.05, 0, 1], size)).toBeNull();
});
