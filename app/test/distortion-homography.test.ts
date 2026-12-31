import { expect, it } from "vitest";
import { placement, warpedFrame } from "@modules/calibrate-distortion/homography";

const size = { width: 40, height: 30 };

it("leaves the frame where the identity puts it, and moves it by the last column", () => {
  expect(warpedFrame([1, 0, 0, 0, 1, 0, 0, 0, 1], size)).toEqual([{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }]);
  expect(warpedFrame([1, 0, 12, 0, 1, -8, 0, 0, 1], size)![2]).toEqual({ x: 52, y: 22 });
});

it("divides by the third row, and draws nothing with a corner behind the picture", () => {
  expect(warpedFrame([1, 0, 0, 0, 1, 0, 0.025, 0, 1], size)![1]).toEqual({ x: 20, y: 0 });
  expect(warpedFrame([1, 0, 0, 0, 1, 0, -0.05, 0, 1], size)).toBeNull();
});

it("reads the shift, the size and the clockwise turn, whatever the last element is", () => {
  const turn = Math.PI / 6, c = 1.5 * Math.cos(turn), s = 1.5 * Math.sin(turn);
  const at = placement([c, -s, 12, s, c, -8, 0, 0, 1].map((h) => 2 * h));
  expect([at.x, at.y, at.scale, at.turn].map((v) => +v.toFixed(9))).toEqual([12, -8, 1.5, 30]);
});
