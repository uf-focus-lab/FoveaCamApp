// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { EXPOSURE_DIGITS, EXPOSURE_STEP_MS, msBounds, msOf, usOf } from "@modules/multi-fovea/exposure-ms";
import { parseSliderEntry, sliderStep } from "@src/ui/slider-step";

const camera = { min: 29, max: 14_995 };
const { min, max } = msBounds(camera);
const shown = (us: number) => msOf(us).toFixed(EXPOSURE_DIGITS);
const typed = (text: string) => usOf(parseSliderEntry(text, min, max, EXPOSURE_DIGITS)!);

it("shows and takes every whole µs between the camera's limits, both included", () => {
  expect(shown(4405)).toBe("4.405");
  for (let us = camera.min; us <= camera.max; us++) if (typed(shown(us)) !== us) expect(typed(shown(us))).toBe(us);
  expect([typed("4.405"), usOf(min), usOf(max)]).toEqual([4405, camera.min, camera.max]);
});

it("keeps limits between two µs inside the camera's, and steps by 100, 10 and 1 µs", () => {
  expect(msBounds({ min: 29.4, max: 14_995.6 })).toEqual({ min: 0.03, max: 14.995 });
  expect([1, 0.1, 0.01].map((scale) => usOf(sliderStep(EXPOSURE_STEP_MS, scale, EXPOSURE_DIGITS)))).toEqual([100, 10, 1]);
  expect(usOf(msOf(4405) + EXPOSURE_STEP_MS)).toBe(4505);
});
