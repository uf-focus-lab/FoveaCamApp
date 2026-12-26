// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { lockMark } from "@modules/disparity-scope/vergence-lock";

describe("vergence lock glyph", () => {
  it("gives each verdict its state and its own title", () => {
    const words = ["locked", "hunting", "ambiguous", "low-score", "stale", "not-following", "held"];
    const marks = words.map(lockMark);
    expect(marks.map(mark => mark?.state)).toEqual(["ok", "warning", "warning", "warning", "warning", "warning", "idle"]);
    expect(new Set(marks.map(mark => mark?.title)).size).toBe(words.length);
    expect(marks[2]!.icon).not.toBe(marks[1]!.icon);
  });
  it("shows nothing for no verdict or an unknown word", () => {
    expect([null, undefined, "constructor", "later", 3].map(lockMark)).toEqual([null, null, null, null, null]);
  });
});
