// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { describe, expect, it } from "vitest";
import { prepareDecoderPsf } from "@lib/decoder-psf";
import {
  checkerOffsetTicks, checkerProfileRange, checkerPsfBand, checkerPsfTrace, checkerPsfViewport,
} from "@modules/mirror-link/checker-profile-plot";

describe("checker intensity plot", () => {
  it("aligns offsets to the centers of pixels in a crop around a fractional detection", () => {
    const range = checkerProfileRange(11, 4, 12.25, [{ offset: 0, intensity: 190 }]);
    expect(range).toEqual({ start: -1.75, end: 2.25, cropStart: -1.75, cropEnd: 2.25 });
    expect(11 - 12.25 - range.start).toBe(0.5);
    expect(14 - 12.25 - range.start).toBe(3.5);
  });

  it("preserves a sample past the crop edge without shifting the crop", () => {
    const range = checkerProfileRange(11, 4, 12.125, [
      { offset: -2, intensity: 7 }, { offset: -1, intensity: 10 }, { offset: 0, intensity: 90 },
    ]);
    expect(range).toEqual({ start: -2, end: 2.375, cropStart: -1.625, cropEnd: 2.375 });
  });

  it("places major and minor ticks in pixel units on a clipped asymmetric axis", () => {
    expect(checkerOffsetTicks(-3.4, 12.6, 160, 29)).toEqual({
      major: [0, 5, 10], minor: [-2.5, 2.5, 7.5, 12.5],
    });
  });

  it("reduces ticks for short axes without inventing a visible zero", () => {
    expect(checkerOffsetTicks(3.8, 12.4, 25, 22)).toEqual({ major: [10], minor: [5] });
  });

  it("registers each native raster texel with the common camera-pixel axes", () => {
    const square = { x: 38, y: 68, size: 144 };
    const x = { radius: 24, samples: 49 }, y = x;
    const { raster, atX, atY, halfSpan } = checkerPsfViewport(square, { x, y });
    expect(halfSpan).toBeCloseTo(24.5);
    expect(raster.x).toBeCloseTo(square.x);
    expect(raster.width).toBeCloseTo(square.size);
    expect(raster.y).toBeCloseTo(square.y);
    expect(raster.height).toBeCloseTo(square.size);
    expect(atX(2) - atX(0)).toBeCloseTo(atY(2) - atY(0));

    for (let i = 0; i < x.samples; i++) {
      expect(raster.x + (i + 0.5) * raster.width / x.samples).toBeCloseTo(atX(i - x.radius));
      expect(raster.y + (i + 0.5) * raster.height / y.samples).toBeCloseTo(atY(i - y.radius));
    }
  });

  it("shows each isolated centerline sample from a thin sheared footprint", () => {
    const cell = {
      row: 0, column: 0, center: { x: 20, y: 20.5 },
      polygon: [{ x: 14.2, y: 19.5 }, { x: 17.2, y: 19.5 }, { x: 25.8, y: 21.5 }, { x: 22.8, y: 21.5 }],
    };
    const image = { width: 40, height: 40, channels: 1, data: new Uint8Array(1600).fill(125) };
    const { tile } = prepareDecoderPsf(image, [cell])(cell)!;
    const plot = checkerPsfTrace(tile.xProfile, (i, value) => [i - tile.x.radius, value]);
    expect(plot).toEqual({ trace: "", isolated: [[-1, 125], [1, 125]] });
  });

  it("draws a whisker for a lone min–max range across a gap in the envelope", () => {
    const lower = new Float32Array([Infinity, 10, Infinity, 30, 40, Infinity, 50]);
    const upper = new Float32Array([-Infinity, 20, -Infinity, 60, 70, -Infinity, 50]);
    expect(checkerPsfBand(lower, upper, (i, value) => [i, value])).toEqual({
      band: "M3,60L4,70L4,40L3,30Z", whiskers: "M1,10L1,20",
    });
  });
});
