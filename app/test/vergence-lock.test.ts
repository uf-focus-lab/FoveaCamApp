// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { lockMark, repeatingMark } from "@modules/disparity-scope/vergence-lock";

describe("vergence lock glyph", () => {
  it("gives each verdict its state and its own title", () => {
    const words = ["locked", "hunting", "ambiguous", "low-score", "stale", "not-following", "held"] as const;
    const marks = words.map(lockMark);
    expect(marks.map(mark => mark?.state)).toEqual(["ok", "warning", "warning", "warning", "warning", "warning", "idle"]);
    expect(new Set(marks.map(mark => mark?.title)).size).toBe(words.length);
    expect(marks[2]!.icon).not.toBe(marks[1]!.icon);
  });
  it("marks a target that repeats beside any verdict but the one that says so", () => {
    expect(repeatingMark("locked", true)).toMatchObject({ icon: "two-peaks", title: expect.stringContaining("repeats") });
    expect(repeatingMark("ambiguous", true)).toBeNull();
    expect(repeatingMark("locked", false)).toBeNull();
  });
  it("shows nothing without a verdict", () => { expect(lockMark(null)).toBeNull(); });
});
