// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// How bright a picture is, for the automatic gain.
import { CHANNELS, type Picture } from "./stages.js";

/** Every eighth pixel of every eighth row is enough for an exposure. */
const STEP = 8;

/** The level `share` of the samples lie above, or 0. */
function above(histogram: Uint32Array, share: number, count: number, floor: number): number {
  let remaining = count * share;
  for (let i = histogram.length - 1; i > floor; i--) {
    remaining -= histogram[i]!;
    if (remaining < 0) return i;
  }
  return floor;
}

/** The brightest 0.5 % of a mosaic, by the largest sample of a color cell. */
function mosaicLevel(data: Uint8Array, width: number, height: number, black: number): number {
  const histogram = new Uint32Array(4096);
  const floor = 4095 * black;
  const row = width * CHANNELS.bayer12p;
  let count = 0;
  for (let y = 0; y < height - 1; y += STEP)
    for (let x = 0; x < width - 1; x += STEP) {
      let peak = 0;
      for (const at of [y * row + x * 1.5, (y + 1) * row + x * 1.5]) {
        const middle = data[at + 1]!;
        peak = Math.max(peak, data[at]! | (middle & 15) << 8, middle >> 4 | data[at + 2]! << 4);
      }
      histogram[peak]!++;
      count++;
    }
  return (above(histogram, 0.005, count, Math.floor(floor)) - floor) / (4095 - floor);
}

/** The brightest 10 % of a converted picture, by luma. */
function lumaLevel(data: ArrayLike<number>, width: number, height: number): number {
  const histogram = new Uint32Array(64);
  let count = 0;
  for (let y = 0; y < height; y += STEP)
    for (let x = 0; x < width; x += STEP) {
      const i = 4 * (y * width + x);
      histogram[(54 * data[i]! + 183 * data[i + 1]! + 19 * data[i + 2]!) >>> 10]!++;
      count++;
    }
  let remaining = Math.ceil(count * 0.9);
  for (let i = 0; i < histogram.length; i++) {
    remaining -= histogram[i]!;
    if (remaining <= 0) return Math.min(255, i * 4 + 2) / 255;
  }
  return 1;
}

/** The bright end of a mosaic about `black`, or of an RGBA picture; null for another format. */
export function levelOf({ data, width, height, format }: Picture, black: number): number | null {
  if (format === "bayer12p") return Math.max(0, mosaicLevel(data as Uint8Array, width, height, black));
  return format === "rgba8" ? lumaLevel(data, width, height) : null;
}
