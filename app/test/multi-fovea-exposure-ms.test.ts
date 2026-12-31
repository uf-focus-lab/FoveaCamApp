// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { msBounds, msOf, usOf } from "@modules/multi-fovea/exposure-ms";

it("keeps an exposure shown in ms in whole µs, and its bounds inside the camera's", () => {
  expect(msOf(4400).toFixed(2)).toBe("4.40");
  expect(usOf(2.3 + 0.1 * 2)).toBe(2500);
  const { min, max } = msBounds({ min: 29, max: 14_995 });
  expect([min, max]).toEqual([0.03, 14.99]);
});
