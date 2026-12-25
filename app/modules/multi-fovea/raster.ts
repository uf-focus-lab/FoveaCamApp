// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Pictures as the matching worker takes them: a camera's frame as it came, made
// into the pixels the matchers read there.
import { unpack12p } from "@lib/fcap-raw";
import type { Pixels } from "@lib/surface/protocol";
import type { Develop } from "@lib/surface/stages";

export type Raster = Pixels & { develop?: Develop };
export type Rgba = { data: ArrayBuffer; width: number; height: number };

/** The mosaic as the surface's shader shows it; `docs/spec/orchestration/frame-surface.md#stages`. */
export function renderBayerRG12p({ data, width: w, height: h, develop: { gainDb, black: share } = { gainDb: 0, black: 0 } }: Raster): Rgba {
  if (w % 2 || w < 4 || h < 4 || data.byteLength < w * h * 1.5)
    throw new Error("Expected tightly packed BayerRG12p rows");
  const raw = unpack12p(new Uint8Array(data), w * h);
  const black = 4095 * share;
  const gain = 10 ** (gainDb / 20);
  // Keep quarter-count precision through bilinear demosaicing and quantize only at display.
  const lut = new Uint8ClampedArray(4096 * 4);
  for (let i = 0; i < lut.length; i++) lut[i] = ((i / 4 - black) * gain + black) * (255 / 4095);
  const out = new Uint32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const blueRow = y & 1;
    for (let i = y * w + 1; i < (y + 1) * w - 1; i++) {
      const v = raw[i - w] + raw[i + w], u = raw[i - 1] + raw[i + 1];
      let row, green, other;
      if ((i & 1) === blueRow) {
        row = lut[raw[i] * 4];
        green = lut[u + v];
        other = lut[raw[i - w - 1] + raw[i - w + 1] + raw[i + w - 1] + raw[i + w + 1]];
      } else {
        row = lut[u * 2];
        green = lut[raw[i] * 4];
        other = lut[v * 2];
      }
      out[i] = 0xff000000 | (green << 8) | (blueRow ? (row << 16) | other : row | (other << 16));
    }
    out[y * w] = out[y * w + 1];
    out[(y + 1) * w - 1] = out[(y + 1) * w - 2];
  }
  out.copyWithin(0, w, 2 * w);
  out.copyWithin(w * (h - 1), w * (h - 2), w * (h - 1));
  return { data: out.buffer, width: w, height: h };
}

/** Null for a format no matcher reads. */
export function rgbaOf(raster: Raster): Rgba | null {
  if (raster.format === "bayer12p") return renderBayerRG12p(raster);
  return raster.format === "rgba8" ? raster : null;
}

/** The middle `rows` rows, on a whole pair of mosaic rows. */
export function middleRows(raster: Raster, rows: number): Raster {
  const { data, width, height, format } = raster;
  const kept = Math.min(height, rows) & ~1;
  const start = (Math.floor((height - kept) / 2)) & ~1;
  const row = width * (format === "bayer12p" ? 1.5 : 4);
  return kept === height ? raster : { ...raster, data: data.slice(start * row, (start + kept) * row), height: kept };
}

export function lumaOf({ data, width, height }: Rgba): ArrayBuffer {
  const rgba = new Uint8Array(data), luma = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < luma.length; i++, j += 4) luma[i] = (rgba[j] + 2 * rgba[j + 1] + rgba[j + 2]) >> 2;
  return luma.buffer;
}
