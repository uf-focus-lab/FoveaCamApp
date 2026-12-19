// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { bandSpread, SATURATED, spread, windowSpread } from "@modules/calibrate-dynamics/analysis";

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

describe("bandSpread", () => {
  // The fovea lens's dot: half its light in a 1.6 px core, the rest in a
  // shoulder and a wide halo (about 80% inside 15 px, as the rig's still dots).
  const psf = (dx: number, dy: number) => {
    const r2 = dx * dx + dy * dy, g = (s: number) => Math.exp(-r2 / (2 * s * s)) / (2 * Math.PI * s * s);
    return 0.5 * g(1.6) + 0.3 * g(4) + 0.2 * g(12);
  };
  const KERNEL = 45;
  function frame(positions: number[], peak: number, seed: number) {
    const width = 900, height = 240, background = 17, pixels = new Float64Array(width * height).fill(background);
    const scale = peak / psf(0, 0), cy = 120.3;
    for (const x of positions) {
      for (let y = Math.floor(cy) - KERNEL; y <= cy + KERNEL; y++) for (let u = Math.floor(x) - KERNEL; u <= x + KERNEL; u++)
        pixels[y * width + u] += scale * psf(u - x, y - cy);
    }
    let s = seed;
    const gauss = () => {
      let sum = 0;
      for (let k = 0; k < 12; k++) { s = (s * 1103515245 + 12345) >>> 0; sum += s / 2 ** 32; }
      return sum - 6;
    };
    const out = new Uint16Array(width * height);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(0, Math.min(4095, Math.round(pixels[i] + 1.5 * gauss())));
    return { width, height, max: 4095, pixels: out };
  }

  it("reads a whole-period swing's amplitude within 0.3% through a haloed dot and a noise floor", () => {
    const B = 180, cx = 450.4, along = (c: { sxx: number }) => c.sxx;
    for (const peak of [150, 400, 900]) for (const phase of [0.1, 1.3, 2.6]) {
      const still = bandSpread(frame([cx], peak, 7), { x0: cx - 60, x1: cx + 60, y0: 80, y1: 160 }).spread!;
      // 73 pulses over 4 periods: equally spaced phases.
      const pulses = Array.from({ length: 73 }, (_, k) => cx + B * Math.sin(phase + 2 * Math.PI * 4 * k / 73));
      const swing = bandSpread(frame(pulses, peak, 11), { x0: cx - 1.2 * B - 60, x1: cx + 1.2 * B + 60, y0: 80, y1: 160 }).spread!;
      expect(Math.abs(Math.sqrt(2 * (along(swing) - along(still))) / B - 1)).toBeLessThan(0.003);
    }
  });

  it("drops a hot pixel and refuses a clipped band", () => {
    const base = frame([450], 400, 3);
    const clean = bandSpread(base, { x0: 390, x1: 510, y0: 80, y1: 160 }).spread!;
    base.pixels[100 * base.width + 500] = 4095;
    expect(bandSpread(base, { x0: 390, x1: 510, y0: 80, y1: 160 }).spread!.sxx).toBeCloseTo(clean.sxx, 6);
    const bright = frame([450], 5000, 3);
    expect(bandSpread(bright, { x0: 390, x1: 510, y0: 80, y1: 160 }).invalid).toBe(SATURATED);
  });
});
