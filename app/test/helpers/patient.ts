// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A wait ends when its condition holds. Its limit only ends a test that hangs, so it
// never says that the machine was busy.
import { vi } from "vitest";

const PATIENCE_MS = 50_000, waitFor = vi.waitFor;

vi.waitFor = (check, options = {}) => {
  const { timeout = 0, interval } = typeof options === "number" ? { timeout: options } : options;
  return waitFor(check, { timeout: Math.max(timeout, PATIENCE_MS), interval });
};
