// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { convertType, cvtColor, save } from "core/Vision";
import { pngSampleEncoding } from "@lib/capture-preview";
import { makeMat } from "@lib/mat";

export async function writeFramePng(
  path: string,
  pixels: Uint8Array | Uint16Array,
  width: number,
  height: number,
  channels: number,
  bitDepth: 8 | 16,
) {
  if (width <= 0 || height <= 0 || ![1, 3, 4].includes(channels) ||
      pixels.length !== width * height * channels)
    throw new Error("Invalid frame layout");
  if (bitDepth === 8 && pixels instanceof Uint16Array)
    throw new Error("A 16-bit frame requires 16-bit PNG output");
  let image = makeMat(pixels, [height, width], channels);
  if (channels === 3) image = cvtColor(image, "RGB2BGR");
  if (channels === 4) image = cvtColor(image, "RGBA2BGRA");
  const encoding = pngSampleEncoding(pixels, bitDepth);
  if (encoding.sample_scale !== 1) image = convertType(image, "16U", encoding.sample_scale, 0);
  if (!(await save(image, path))) throw new Error("Could not write frame PNG");
  return encoding;
}
