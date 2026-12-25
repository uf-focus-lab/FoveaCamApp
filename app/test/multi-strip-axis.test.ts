// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { StripOrientation, stripAxis } from "@modules/multi-fovea/strip-axis";
import { steeringField } from "@modules/multi-fovea/planner/field";

const center = { x: 64, y: 64 };
const size = { width: 128, height: 128 };
const field = steeringField(size, center, { x: 380, y: 400 }, { L: size, R: size }, { L: p => p, R: p => p }, 170);

function frame(angle: number, shift: number) {
  const image = new Uint8Array(128 * 128 * 4);
  const slope = Math.tan(angle * Math.PI / 180) * field.focal.y / field.focal.x;
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
    const i = (128 * y + x) * 4;
    image[i + 3] = 255;
    image[i + 2] = Math.abs(y - 64 - slope * (x - 64) - shift) < 1.8 && x % 7 !== 0 ? 249 : (x + y * 7) % 87;
  }
  return { data: image.buffer, width: 128, height: 128, format: "rgba8" as const };
}

it("measures a broken bright strip and scans across it", () => {
  const filter = new StripOrientation();
  let axis = 0;
  for (const shift of [-.3, .5, -.1, .2, -.5]) {
    const tilt = stripAxis(frame(23, shift), center, field);
    expect(tilt).toBeCloseTo(23, 0);
    axis = filter.update(tilt, axis);
  }
  expect(axis).toBe(23);
  expect(stripAxis(frame(0, 30), center, field)).toBeUndefined();
});

it("holds the scan through noise, a perpendicular outlier, missing data and the line angle seam", () => {
  const filter = new StripOrientation();
  for (const tilt of [89.8, -89.7, 89.5, 0, 89.6, undefined, -89.6, 89.5, -89.7])
    expect(filter.update(tilt, 90)).toBe(90);
  filter.update(-83, 90);
  expect(filter.update(-83, 90)).toBe(97);
});
