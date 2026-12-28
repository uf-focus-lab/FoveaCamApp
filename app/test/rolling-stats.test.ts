// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { expect, it } from "vitest";
import { RollingStats } from "@lib/util/rolling";

it("resetMax clears only the window's maximum, not the rolling mean", () => {
  const stats = new RollingStats(0.5, 2, "ms");
  stats.push(10);
  stats.push(20);
  const { mean } = stats;
  expect([stats.max, mean > 0]).toEqual([20, true]);
  stats.resetMax();
  expect([stats.max, stats.mean]).toEqual([0, mean]);
  stats.push(5);
  expect(stats.max).toBe(5);
});
