// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { it, expect } from "vitest";
import { levelOf } from "@lib/surface/level";
import { middleRows, renderBayerRG12p } from "@modules/multi-fovea/raster";

function mosaic(r: number, g: number, b: number) {
  const data = new Uint8Array(24);
  for (let i = 0; i < 8; i++) {
    const [a, c] = i % 4 < 2 ? [r, g] : [g, b];
    data.set([a, (a >> 8) | (c << 4), c >> 4], i * 3);
  }
  return data;
}

it("preserves Bayer colors and low bits while scaling about black without altering recorded samples", () => {
  const wire = mosaic(21, 19, 16);
  const before = wire.slice();
  const { data: rgba } = renderBayerRG12p({ data: wire.buffer, width: 4, height: 4, format: "bayer12p",
    develop: { gainDb: 48, black: 16 / 4095 } });
  expect(Array.from(new Uint8Array(rgba))).toEqual(Array(16).fill([79, 48, 1, 255]).flat());
  expect(wire).toEqual(before);
});

it("reads the bright end of a picture without demosaicing it", () => {
  const wire = new Uint8Array(16 * 16 * 1.5);
  const cell = mosaic(21, 19, 16);
  for (let row = 0; row < 16; row++) for (let i = 0; i < 4; i++) wire.set(cell.subarray((row % 4) * 6, (row % 4) * 6 + 6), row * 24 + i * 6);
  expect(levelOf({ data: wire, width: 16, height: 16, format: "bayer12p" }, 16 / 4095)).toBeCloseTo(5 / 4079, 6);
  const gray = new Uint8Array(16 * 16 * 4).fill(100);
  expect(levelOf({ data: gray, width: 16, height: 16, format: "rgba8" }, 0)).toBeCloseTo(102 / 255, 6);
});

it("takes the middle rows of a mosaic on a whole pair of rows", () => {
  const data = Uint8Array.from({ length: 4 * 1.5 * 10 }, (_, i) => Math.floor(i / 6)).buffer;
  const kept = middleRows({ data, width: 4, height: 10, format: "bayer12p" }, 5);
  expect(kept.height).toBe(4);
  expect(new Uint8Array(kept.data)[0]).toBe(2);
});
