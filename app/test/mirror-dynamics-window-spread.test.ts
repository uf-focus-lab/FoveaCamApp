// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { SATURATED, spread, windowSpread } from "@modules/calibrate-dynamics/analysis";

function raster(lit: [number, number, number][]) {
  const width = 64, height = 48, pixels = new Uint16Array(width * height);
  for (const [x, y, v] of lit) pixels[y * width + x] = v;
  return { width, height, max: 4095, pixels };
}

describe("windowSpread", () => {
  const trail: [number, number, number][] = [[28, 24, 4095], [32, 24, 4095], [36, 24, 4095]];

  it("ignores lit scene outside the window that rejects the whole frame", () => {
    const frame = raster([...trail, [0, 10, 2000]]);
    expect(spread(frame, 3).invalid).toBe("Light touches the frame edge");
    const lit = windowSpread(frame, { x0: 20, y0: 16, x1: 44, y1: 32 }, 3);
    expect(lit.spread!.x).toBeCloseTo(32);
    expect(lit.spread!.sxx).toBeCloseTo(32 / 3);
  });

  it("measures above the window's own background", () => {
    const frame = raster(trail);
    for (let i = 0; i < frame.pixels.length; i++) frame.pixels[i] += 690 + (i % 7);
    const lit = windowSpread(frame, { x0: 20, y0: 16, x1: 44, y1: 32 }, 3);
    expect(lit.spread!.x).toBeCloseTo(32, 1);
    expect(lit.spread!.sxx).toBeCloseTo(32 / 3, 0);
  });

  it("refuses a window whose light clipped at full scale", () => {
    const blob: [number, number, number][] = [];
    for (let x = 28; x < 34; x++) blob.push([x, 24, 4095]);
    const lit = windowSpread(raster(blob), { x0: 20, y0: 16, x1: 44, y1: 32 }, 3);
    expect(lit.invalid).toBe(SATURATED);
    expect(lit.saturatedPx).toBe(6);
    expect(windowSpread(raster(trail), { x0: 20, y0: 16, x1: 44, y1: 32 }, 3).spread).toBeTruthy();
  });

  it("refuses a trail that runs past the window", () => {
    expect(windowSpread(raster(trail), { x0: 32, y0: 16, x1: 44, y1: 32 }, 3).invalid).toBe("Light runs past the ring window");
  });
});
