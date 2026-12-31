import { describe, expect, it } from "vitest";
import { arrowHint, cursorMeets, parseSliderEntry, readoutWidth, stepDigits, typedArrow, typedArrowHint } from "@src/ui/slider-step";

describe("the cursor among the texts", () => {
  // A 200 px track with "Gain" at its left and "3.0 dB" at its right.
  const texts = [[6, 32], [158, 194]] as const, at = (px: number) => cursorMeets(px / 200, 200, texts);

  it("leaves the carets alone within 4 px of a text", () => {
    for (const px of [6, 20, 32, 36, 154, 158, 170, 194, 198]) expect(at(px), `${px}`).toBe(true);
  });

  it("is joined by its line from 4 px on", () => {
    for (const px of [37, 40, 100, 150, 153]) expect(at(px), `${px}`).toBe(false);
  });

  it("stands whole inside both ends", () => {
    const end = (ratio: number, text: readonly [number, number]) => cursorMeets(ratio, 200, [text]);
    // The line at 2 to 4 px and at 196 to 198 px.
    expect([end(0, [7.5, 30]), end(0, [8, 30])]).toEqual([true, false]);
    expect([end(1, [150, 192.5]), end(1, [150, 192])]).toEqual([true, false]);
  });

  it("knows no text in an empty lane", () => {
    expect(cursorMeets(0.5, 200, [[100, 100], [120, 90]])).toBe(false);
  });
});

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

  it("steps a typed value by 100, 1000 with Shift and 1 with Ctrl or Cmd", () => {
    const range = { min: 50, max: 5000, step: 100, digits: 0 };
    const press = (text: string, key: string, keys = {}) => typedArrow({ key, ...keys } as KeyboardEvent, text, 700, range);
    expect(press("1234", "ArrowUp")).toBe(1334);
    expect(press("1234", "ArrowUp", { shiftKey: true })).toBe(2234);
    expect(press("1234", "ArrowDown", { metaKey: true })).toBe(1233);
    expect(press("4500", "ArrowUp", { shiftKey: true })).toBe(5000);
    expect(press("9999", "ArrowUp")).toBe(800);
    expect(press("1234", "ArrowLeft")).toBeUndefined();
    expect(typedArrowHint(100, 0)).toBe("Up and Down step 100, Shift 1000, Ctrl or Cmd 1");
    expect(typedArrowHint(0.5, 1)).toBe("Up and Down step 0.5, Shift 5, Ctrl or Cmd 0.1");
  });

  it("derives the readout digits from the step", () => {
    expect(stepDigits(1)).toBe(0);
    expect(stepDigits(0.02)).toBe(2);
    expect(stepDigits(0.1 * 3)).toBe(1);
  });
});
