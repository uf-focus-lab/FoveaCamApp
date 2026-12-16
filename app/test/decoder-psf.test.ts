import { describe, expect, it } from "vitest";
import type { CheckerImage } from "../lib/checker-detail";
import { prepareDecoderPsf, psfCenterline, type PsfCell } from "../lib/decoder-psf";

function frame(width = 96, height = 48): CheckerImage {
  return { width, height, channels: 1, data: new Uint8Array(width * height) };
}

function cell(column: number, x: number, y: number, dx = 4, dy = 4): PsfCell {
  return { row: 0, column, center: { x, y },
    polygon: [{ x: x - dx, y: y - dy }, { x: x + dx, y: y - dy },
      { x: x + dx, y: y + dy }, { x: x - dx, y: y + dy }] };
}

describe("aligned decoder PSF", () => {
  it("uses the largest selectable support for the common grid and averages only complete bright supports", () => {
    const image = frame();
    const first = cell(0, 18, 15), second = cell(1, 40, 25);
    const clipped = cell(2, 1, 7, 15), dark = { ...cell(3, 64, 25), aggregate: false };
    image.data[15 * image.width + 18] = 100;
    image.data[15 * image.width + 19] = 10;
    image.data[25 * image.width + 40] = 200;
    image.data[26 * image.width + 40] = 40;
    image.data[7 * image.width + 1] = 255;
    image.data[25 * image.width + 64] = 255;
    const cells = [first, second, clipped, dark];
    const measure = prepareDecoderPsf(image, cells);
    const { tile, envelope } = measure(null)!;
    expect([tile.x.samples, tile.y.samples]).toEqual([31, 31]);
    for (const spot of cells) {
      const selection = measure(spot)!.tile;
      expect([selection.x, selection.y]).toEqual([tile.x, tile.y]);
    }
    expect(psfCenterline(measure(clipped)!.tile, "X")[0]).toBeNaN();
    expect(psfCenterline(tile, "X")[0]).toBeNaN();
    expect(tile.pixels[0]).toBeNaN();
    expect(envelope!.count).toBe(2);
    expect(psfCenterline(tile, "X")[tile.x.radius]).toBe(150);
    expect(psfCenterline(tile, "X")[tile.x.radius + 1]).toBe(5);
    expect(psfCenterline(tile, "Y")[tile.y.radius + 1]).toBe(20);
    expect(envelope!.xMin[tile.x.radius]).toBe(100);
    expect(envelope!.xMax[tile.x.radius]).toBe(200);
    expect(envelope!.yMin[tile.y.radius + 1]).toBe(0);
    expect(envelope!.yMax[tile.y.radius + 1]).toBe(40);
  });

  it("keeps raster and profile samples aligned across a wide footprint with a fractional center", () => {
    const image = frame(192, 128);
    const focus = cell(0, 90.25, 60, 55, 30);
    image.data[60 * image.width + 92] = 200;
    image.data[61 * image.width + 90] = 120;
    const { tile } = prepareDecoderPsf(image, [focus])(focus)!;
    const x = psfCenterline(tile, "X"), y = psfCenterline(tile, "Y");
    expect(tile.x.samples).toBe(111);
    expect(tile.y.samples).toBe(111);
    const centerRow = tile.y.radius * tile.x.samples;
    expect(tile.pixels.subarray(centerRow, centerRow + tile.x.samples)).toEqual(x);
    expect(tile.pixels.filter((_, i) => i % tile.x.samples === tile.x.radius)).toEqual(y);
    expect(x[tile.x.radius + 1]).toBe(50);
    expect(x[tile.x.radius + 2]).toBe(150);
    expect(y[tile.y.radius + 1]).toBe(90);
  });

  it("represents a ten-pixel spot with ten raster samples and ten centerline samples", () => {
    const image = frame(112, 112);
    const focus = cell(0, 55, 55, 40, 40);
    for (let y = 51; y <= 60; y++) image.data.fill(255, y * image.width + 51, y * image.width + 61);
    const measure = prepareDecoderPsf(image, [focus]);
    const { tile } = measure(focus)!;
    expect(tile.pixels.filter(value => value === 255)).toHaveLength(100);
    expect(tile.xProfile.filter(value => value === 255)).toHaveLength(10);
    expect(tile.yProfile.filter(value => value === 255)).toHaveLength(10);

    const { tile: mean } = measure(null)!;
    expect([mean.x.samples, mean.y.samples]).toEqual([81, 81]);
    expect(mean.pixels).toEqual(tile.pixels);
    expect(mean.xProfile).toEqual(tile.xProfile);
    expect(mean.yProfile).toEqual(tile.yProfile);
  });

  it("does not incorporate zero padding where only the wider cells were sampled", () => {
    const image = frame();
    const near = cell(0, 20, 15, 2), wide = cell(1, 60, 15, 8);
    image.data[15 * image.width + 66] = 150;
    const { tile, envelope } = prepareDecoderPsf(image, [near, wide])(null)!;
    const i = tile.x.radius + 6;
    expect(psfCenterline(tile, "X")[i]).toBe(150);
    expect(envelope!.xMin[i]).toBe(150);
    expect(envelope!.xMax[i]).toBe(150);
  });

  it("centers Pixel measurements on light within their inferred footprint", () => {
    const image = frame();
    const focus = { ...cell(0, 33, 20, 14), refineCenter: true };
    image.data[20 * image.width + 40] = 120;
    image.data[20 * image.width + 41] = 240;
    image.data[20 * image.width + 48] = 255;
    const { tile } = prepareDecoderPsf(image, [focus])(focus)!;
    expect(psfCenterline(tile, "X")[tile.x.radius]).toBe(240);
  });

  it("masks neighboring light outside a sheared cell, including fractional taps", () => {
    const image = frame();
    image.data.fill(200);
    for (let y = 0; y < image.height; y++)
      image.data.fill(150, y * image.width + 48, (y + 1) * image.width);
    for (const [x, y] of [[22, 20], [20, 22], [25, 20]]) image.data[y * image.width + x] = 255;
    const sheared: PsfCell = { ...cell(0, 20.25, 20.25),
      polygon: [{ x: 13, y: 14.25 }, { x: 15.5, y: 14.25 }, { x: 27.5, y: 26.25 }, { x: 25, y: 26.25 }] };
    const measure = prepareDecoderPsf(image, [sheared, cell(1, 60.25, 20.25, 8, 6)]);
    const { tile: picked } = measure(sheared)!;
    const at = (dx: number, dy: number) => (picked.y.radius + dy) * picked.x.samples + picked.x.radius + dx;
    expect(picked.pixels[at(0, 0)]).toBe(200);
    expect(picked.pixels[at(1, 0)]).toBe(200);
    expect(picked.pixels[at(5, 0)]).toBeNaN();
    expect(picked.xProfile[picked.x.radius + 1]).toBe(200);
    expect(picked.yProfile[picked.y.radius + 1]).toBe(200);
    expect(picked.xProfile[picked.x.radius + 5]).toBeNaN();

    const { tile, envelope } = measure(null)!;
    expect(tile.xProfile[tile.x.radius + 1]).toBe(175);
    expect(envelope!.xMax[tile.x.radius + 1]).toBe(200);
    expect(tile.xProfile[tile.x.radius + 5]).toBe(150);
    expect(tile.pixels[tile.y.radius * tile.x.samples + tile.x.radius + 5]).toBe(150);
    expect(envelope!.xMin[tile.x.radius + 5]).toBe(150);
    expect(envelope!.xMax[tile.x.radius + 5]).toBe(150);
  });
});
