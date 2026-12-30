import { describe, expect, it } from "vitest";
import { arrowHint, parseSliderEntry, readoutWidth, stepDigits } from "@src/ui/slider-step";

describe("editable slider entry", () => {
  it("parses, rounds to the readout and clamps to the bounds", () => {
    expect(parseSliderEntry("42.26", 10, 120, 1)).toBe(42.3);
    expect(parseSliderEntry(" 500 ", 10, 120, 1)).toBe(120);
    expect(parseSliderEntry("-3", 10, 120, 0)).toBe(10);
    expect(parseSliderEntry("0.25", 1, 0, 2)).toBe(0.25);
  });

  it("rejects text that is not a number", () => {
    for (const text of ["", "abc", "1,5", "--1", "1e400"]) expect(parseSliderEntry(text, 0, 1, 2)).toBeNull();
  });

  it("leaves an unclamped slider's value unbounded", () => {
    expect(parseSliderEntry("250", 0, 100, 0, false)).toBe(250);
  });

  it("reserves room for the widest readout", () => {
    expect(readoutWidth(-25, 25, 1)).toBe(5);
    expect(readoutWidth(1, 64, 0)).toBe(2);
  });

  it("names the arrow steps down to the last digit shown", () => {
    expect(arrowHint(100, 0)).toBe("Arrow keys step 100, Shift 10, Shift+Alt 1");
    expect(arrowHint(1, 0)).toBe("Arrow keys step 1");
    expect(arrowHint(0.1, 2)).toBe("Arrow keys step 0.1, Shift 0.01");
  });

  it("derives the readout digits from the step", () => {
    expect(stepDigits(1)).toBe(0);
    expect(stepDigits(0.02)).toBe(2);
    expect(stepDigits(0.1 * 3)).toBe(1);
  });
});
