// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { newExits } from "../src/profiler/exit-view";

it("counts the exits since the Log was read, and from zero after a new history", () => {
  expect(newExits(3, 0)).toBe(3);
  expect(newExits(3, 3)).toBe(0);
  expect(newExits(1, 3)).toBe(1);
});
