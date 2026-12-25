// The CPU form of the display stages: the reference `npm run test:surface` holds the
// shader to. spec: docs/spec/orchestration/frame-surface.md#stages
import { describe, expect, it } from "vitest";
import { extentOf, type Picture, type Stages } from "@lib/surface/stages";
import { renderStages } from "./helpers/surface-reference";
import { colormapTable } from "@lib/surface/colormaps";
import { containRect, framePoint } from "@lib/surface/coordinates";
import { sliceRect } from "@modules/manual-control/slice";
import { DRAWN, TURBO_RGB } from "./helpers/surface-fixture";
import { thumbCrop } from "@modules/multi-fovea/rolling-view";

const gray = (values: number[], width = values.length): Picture =>
  ({ data: Uint8Array.from(values), width, height: values.length / width, format: "gray8" });
const reds = (a: Picture, stages: Stages, width = a.width, height = a.height, b: Picture | null = null) =>
  [...renderStages(a, b, stages, width, height)].filter((_, i) => i % 4 === 0);

describe("display stages", () => {
  it("without stages shows the picture as it is, at any zoom", () => {
    expect(reds(gray([1, 90, 200, 255], 2), {})).toEqual([1, 90, 200, 255]);
    expect(reds(gray([10, 250]), { filter: "nearest" }, 4, 1)).toEqual([10, 10, 250, 250]);
  });
  it("averages every texel of a shrunk picture and interpolates an enlarged one", () => {
    expect(reds(gray([0, 100, 200, 40]), {}, 2, 1)).toEqual([50, 120]);
    expect(reds(gray([0, 200]), {}, 4, 1)).toEqual([0, 50, 150, 200]);
  });
  it("shows only the crop, without bleeding from its neighbours", () => {
    expect(reds(gray([255, 10, 20, 255]), { crop: { x: 1, y: 0, width: 2, height: 1 } }, 4, 1)).toEqual([10, 13, 18, 20]);
  });
  it("applies gain above the black level, then gamma, then inversion", () => {
    expect(reds(gray([0, 50, 100, 200]), { gainDb: 20 * Math.log10(2) })).toEqual([0, 100, 200, 255]);
    expect(reds(gray([51, 102]), { gainDb: 20 * Math.log10(2), black: 0.2 })).toEqual([51, 153]);
    expect(reds(gray([64]), { gamma: 2 })).toEqual([128]);
    expect(reds(gray([0, 55]), { invert: true })).toEqual([255, 200]);
  });
  it("maps a range of a float picture through the colors", () => {
    const depth: Picture = { data: Float32Array.of(-257, -256, 255), width: 3, height: 1, format: "f32" };
    const turbo = colormapTable("turbo");
    const out = renderStages(depth, null, { range: { min: -256, max: 255 }, colormap: "turbo" }, 3, 1);
    expect([...out.slice(0, 4)]).toEqual([...turbo.slice(0, 4)]);
    expect([...out.slice(4, 8)]).toEqual([...turbo.slice(0, 4)]);
    expect([...out.slice(8, 12)]).toEqual([...turbo.slice(255 * 4)]);
  });
  it("joins two pictures as an anaglyph, their difference or side by side", () => {
    const L: Picture = { data: Uint8Array.of(10, 20, 30, 255), width: 1, height: 1, format: "rgba8" }, R = gray([100]);
    expect([...renderStages(L, R, { mix: { mode: "anaglyph", style: "RC" } }, 1, 1)]).toEqual([10, 100, 100, 255]);
    expect([...renderStages(L, R, { mix: { mode: "difference" } }, 1, 1)]).toEqual([90, 80, 70, 255]);
    expect(reds(L, { mix: { mode: "beside" } }, 2, 1, R)).toEqual([10, 100]);
    expect(extentOf(L, R, { mix: { mode: "beside" } })).toEqual({ x: 0, y: 0, width: 2, height: 1 });
  });
});

describe("what the CPU bricks drew", () => {
  it("has OpenCV's Turbo table", () => {
    expect([...colormapTable("turbo")].filter((_, i) => i % 4 < 3)).toEqual([...TURBO_RGB]);
  });
  it.each(DRAWN)("$name", ({ a, b, stages, wanted }) => {
    expect([...renderStages(a, b, stages, a.width, a.height)]).toEqual([...wanted]);
  });
});

describe("coordinates", () => {
  it("maps a pointer back to the texel under it at any size and scale", () => {
    const frame = { width: 1440, height: 1080 };
    for (const box of [{ width: 800, height: 800 }, { width: 2000, height: 300 }]) {
      const fit = containRect(box, frame)!;
      expect(fit.width / fit.height).toBeCloseTo(4 / 3);
      expect(Math.max(fit.width - box.width, fit.height - box.height)).toBeCloseTo(0);
      const canvas = { left: 13, top: 7, ...fit };
      for (const p of [{ x: 0, y: 0 }, { x: 720.5, y: 33 }, { x: 1440, y: 1080 }]) {
        const pointer = { x: canvas.left + (p.x / frame.width) * fit.width, y: canvas.top + (p.y / frame.height) * fit.height };
        const back = framePoint(pointer, canvas, frame);
        expect(back.x).toBeCloseTo(p.x);
        expect(back.y).toBeCloseTo(p.y);
      }
      expect(framePoint({ x: -500, y: 5000 }, canvas, frame)).toEqual({ x: 0, y: 1080 });
    }
    expect(containRect({ width: 0, height: 10 }, frame)).toBeNull();
  });
  it("cuts the sliced view and a target's thumbnail inside the frame", () => {
    const frame = { width: 900, height: 600 };
    expect(sliceRect({ x: 450, y: 300 }, frame, 9)).toEqual({ x: 400, y: 300 - 600 / 18, width: 100, height: 600 / 9 });
    expect(sliceRect({ x: 0, y: 0 }, frame, 9)).toMatchObject({ x: 0, y: 0 });
    const thumb = thumbCrop({ x: 880, y: 590, width: 64, height: 64 }, frame)!;
    expect(thumb.width / thumb.height).toBeCloseTo(4 / 3);
    expect([thumb.x + thumb.width, thumb.y + thumb.height]).toEqual([900, 600]);
    expect(thumbCrop({ x: 0, y: 0, width: 9, height: 9 }, { width: 3, height: 2 })).toBeNull();
  });
});
