// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
/** A checker at the rig's geometry: rows of alternating spots, sweep straight down. */
export const RIG = { width: 1440, height: 1080, rowPitch: 20.8, columnPitch: 23.4 };
export function rigChecker(seq = 0, g = RIG) {
  const { width, height, rowPitch, columnPitch } = g, data = new Uint8Array(width * height).fill(11);
  let n = 0;
  for (let r = 0; r * rowPitch < height - 12; r++) for (let c = r % 2; c * columnPitch < width - 12; c += 2) {
    const x = 8 + c * columnPitch + .4 * Math.sin(seq + r), y = 8 + r * rowPitch + .4 * Math.cos(seq * 1.3 + c); n++;
    for (let py = Math.max(0, Math.floor(y - 7)); py < Math.min(height, y + 7); py++) for (let px = Math.max(0, Math.floor(x - 9)); px < Math.min(width, x + 9); px++)
      data[py * width + px] = Math.max(data[py * width + px]!, Math.round(11 + 195 * Math.exp(-(((px - x) / 2.6) ** 2 + ((py - y) / 1.5) ** 2) / 2)));
  }
  return { image: { data, width, height, channels: 1 }, count: n };
}
