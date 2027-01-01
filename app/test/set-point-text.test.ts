// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import SetPoints from "@src/set-points";
import { setPointText } from "@src/set-points/text";

it("writes a typed distance in metres, as the sliders do", () => {
  const [point] = new SetPoints("1, -2, 1.0, 0.5").output as number[][];
  expect(setPointText(point)).toBe("+1.00°, -2.00°, 1.00 m, +0.50°");
});
