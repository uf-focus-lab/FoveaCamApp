// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { replaceQuestion } from "@modules/calibrate-intrinsic/replace-question";

describe("Calibrate's question", () => {
  const fov = { x: 0.7, y: 0.5 }, calibrated_at = "2026-12-30T15:20:00.000Z";
  it("is asked only where a calibration is in force", () => {
    expect(replaceQuestion(null)).toBeNull();
    expect(replaceQuestion({ fov: null, rms: null, calibrated_at: null })).toBeNull();
    expect(replaceQuestion({ fov, rms: null, calibrated_at: null })).toBe("Replace the calibration");
  });
  it("names the error and the day of what it replaces", () => {
    expect(replaceQuestion({ fov, rms: 0.27, calibrated_at })).toMatch(/^Replace 0\.270 px · \S*2026\S*$/);
    expect(replaceQuestion({ fov: null, rms: null, calibrated_at })).toMatch(/^Replace \S*2026\S*$/);
  });
});
