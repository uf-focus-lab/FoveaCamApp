import * as nativeVision from "core/Vision";

export type RasterRange = { low: number; high: number };

/** The optical readers use max(R,G,B) and ignore alpha. Two-channel and
 * monochrome input use the first channel, as in the original readers. */
export function reducePixelRaster(data: Uint8Array, channels: number, output: Uint8Array): RasterRange {
  if ((channels === 3 || channels === 4) && output.length &&
      typeof nativeVision.maxChannelRaster === "function") {
    return nativeVision.maxChannelRaster(data, channels, output);
  }
  let low = 255, high = 0;
  for (let i = 0, offset = 0; i < output.length; i++, offset += channels) {
    const value = channels >= 3 ? Math.max(data[offset], data[offset + 1], data[offset + 2]) : data[offset];
    output[i] = value;
    if (value < low) low = value;
    if (value > high) high = value;
  }
  return { low, high };
}
