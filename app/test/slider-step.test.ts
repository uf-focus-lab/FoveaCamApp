import { describe, expect, it } from "vitest";
import { arrowSlider, modifierScale, sliderStep, sliderTicks, snapSlider } from "@src/ui/slider-step";
const noModifiers = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
describe("slider input grids", () => {
  it("snaps mouse positions to zero-anchored multiples without float residue", () => {
    expect(snapSlider(50.001, 1)).toBe(50);
    expect(snapSlider(0.29999999999999, 0.1)).toBe(0.3);
    expect(snapSlider(-0.26, 0.1)).toBe(-0.3);
  });
  it("uses each modifier and combinations for drag and keyboard precision", () => {
    for (const key of ["ctrlKey", "metaKey", "altKey", "shiftKey"] as const) {
      const step = sliderStep(1, modifierScale({ ...noModifiers, [key]: true }));
      expect(step).toBe(0.1);
      expect(snapSlider(12.345, step)).toBe(12.3);
      expect(arrowSlider(12.345, step, 1)).toBe(12.4);
    }
    expect(sliderStep(1, modifierScale({ ...noModifiers, ctrlKey: true, shiftKey: true }))).toBe(0.01);
  });
  it("arrows discard off-grid residuals and move in the requested direction", () => {
    expect(arrowSlider(50.001, 1, 1)).toBe(51);
    expect(arrowSlider(50.001, 1, -1)).toBe(50);
    expect(arrowSlider(-0.26, 0.1, 1)).toBe(-0.2);
    expect(arrowSlider(-0.26, 0.1, -1)).toBe(-0.3);
    expect(arrowSlider(0.3, 0.1, 1)).toBe(0.4);
    expect(arrowSlider(0.3, 0.1, -1)).toBe(0.2);
  });
  it("readout precision forbids invisible input digits even with modifiers", () => {
    const step = sliderStep(1, 0.0001, 1);
    expect(step).toBe(0.1);
    expect(snapSlider(50.001, step)).toBe(50);
    expect(arrowSlider(50, step, 1)).toBe(50.1);
    expect(sliderStep(0.25, 1, 1)).toBe(0.5);
    expect(sliderStep(0.005, 1)).toBe(0.005);
  });
});

describe("slider ticks", () => {
  it("aligns ticks to the zero-anchored input grid through fractional bounds", () => {
    const marks = sliderTicks(-0.3, 0.55, sliderStep(0.25, 1, 1), 200, true);
    expect(marks).toEqual([{ value: 0, major: true }, { value: 0.5, major: true }]);
    expect(sliderTicks(-0.3, 0.35, 0.1, 300, true).map((mark) => mark.value))
      .toEqual([-0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3]);
  });

  it("groups crowded marks into whole steps and keeps the same major marks in both modes", () => {
    const width = 160;
    const marks = sliderTicks(-100, 100, 0.1, width, true);
    const major = marks.filter((mark) => mark.major);
    expect(major).toEqual(sliderTicks(-100, 100, 0.1, width, false));
    expect(major.length).toBeGreaterThan(1);
    expect(marks.length).toBeLessThanOrEqual(Math.floor(width / 5) + 1);
    expect(marks.every(({ value }) => Math.abs(value / 0.1 - Math.round(value / 0.1)) < 1e-9)).toBe(true);
    expect(marks.some((mark) => !mark.major)).toBe(true);
  });

  it("omits marks when there is no measurable span, step, or track width", () => {
    expect(sliderTicks(5, 5, 1, 160, true)).toEqual([]);
    expect(sliderTicks(0, 5, 0, 160, true)).toEqual([]);
    expect(sliderTicks(0, 5, 1, 0, true)).toEqual([]);
  });
});
