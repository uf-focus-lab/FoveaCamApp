// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { StreamPayload } from "@lib/orchestrator/client";
import type { StereoObservation, TargetExposure } from "./contract";
import { matchStereo } from "./stereo-match";

export type WideRaster = Pick<StreamPayload, "data" | "shape" | "channels">;
export type WideMatchInput = {
  crop: NonNullable<TargetExposure["wideVergence"]>;
  wide: WideRaster;
  eyes: Partial<Record<"L" | "R", WideRaster>>;
  minScore?: number;
};

export function matchWide({ crop, wide, eyes, minScore }: WideMatchInput) {
  const matches: NonNullable<StereoObservation["wide"]>["matches"] = {};
  for (const eye of ["L", "R"] as const) {
    const image = eyes[eye], geometry = crop.eyes[eye];
    if (!image || !geometry) continue;
    const [rows, columns] = image.shape;
    const width = Math.min(128, 2 * Math.floor(columns / geometry.scale.x * .38));
    const height = Math.min(80, 2 * Math.floor(rows / geometry.scale.y * .38));
    if (!(width >= 40 && height >= 28)) continue;
    const { center, scale, inverseHomography: h } = geometry;
    const left = resample(image, width, height, (x, y) => {
      const u = center.x + x * scale.x, v = center.y + y * scale.y;
      const w = h[6] * u + h[7] * v + h[8];
      return [(h[0] * u + h[1] * v + h[2]) / w, (h[3] * u + h[4] * v + h[5]) / w];
    });
    const right = resample(wide, width, height, (x, y) => [crop.center.x + x, crop.center.y + y]);
    matches[eye] = left && right
      ? matchStereo({ width, height, left, right, minScore, correlationOnly: true }) : null;
  }
  return matches;
}

function resample(image: WideRaster, width: number, height: number,
                  map: (x: number, y: number) => [number, number]) {
  const { channels } = image;
  if (!image.data || (channels !== 4 && channels !== 1)) return;
  const [rows, columns] = image.shape;
  const input = new Uint8Array(image.data), output = new Uint8Array(width * height * 4);
  if (input.length < rows * columns * channels) return;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [u, v] = map(x - width / 2, y - height / 2);
      if (!(u >= 0 && v >= 0 && u < columns - 1 && v < rows - 1)) return;
      const col = Math.floor(u), row = Math.floor(v), s = u - col, t = v - row;
      const i = (row * columns + col) * channels, j = i + columns * channels;
      const k = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const offset = channels === 1 ? 0 : c;
        output[k+c] = (1-t) * ((1-s)*input[i+offset] + s*input[i+offset+channels])
          + t * ((1-s)*input[j+offset] + s*input[j+offset+channels]);
      }
    }
  }
  return output.buffer;
}
