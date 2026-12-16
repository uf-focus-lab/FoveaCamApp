// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { unpack12p } from "@lib/fcap-raw";

export type RawGainInput = {
  data: ArrayBuffer;
  width: number;
  height: number;
  digitalGainDb: number;
  blackLevelPct: number;
};

function sceneLevel(raw: Uint16Array, width: number, height: number, black: number) {
  const histogram = new Uint32Array(4096);
  let n = 0;
  for (let y = 0; y < height - 1; y += 8) {
    for (let i = y * width; i < (y + 1) * width - 1; i += 8) {
      histogram[Math.max(raw[i], raw[i + 1], raw[i + width], raw[i + width + 1])]++;
      n++;
    }
  }
  let remaining = n * 0.005;
  for (let i = 4095; i > black; i--) {
    remaining -= histogram[i];
    if (remaining < 0) return (i - black) / (4095 - black);
  }
  return 0;
}

export function renderBayerRG12p({ data, width: w, height: h, digitalGainDb, blackLevelPct }: RawGainInput) {
  if (w % 2 || w < 4 || h < 4 || data.byteLength < w * h * 1.5)
    throw new Error("Expected tightly packed BayerRG12p rows");
  const raw = unpack12p(new Uint8Array(data), w * h);
  const black = 4095 * blackLevelPct / 100;
  const gain = 10 ** (digitalGainDb / 20);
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
  return { rgba: out.buffer, level: sceneLevel(raw, w, h, black) };
}
