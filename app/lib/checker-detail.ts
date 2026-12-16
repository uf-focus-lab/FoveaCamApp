// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

import type { CheckerCell, CheckerDetail } from "./checker-decoder.js";

export type CheckerImage = {
  data: Uint8Array;
  width: number;
  height: number;
  channels: number;
};

export function intensityAt(image: CheckerImage, index: number): number {
  const { data, channels } = image;
  if (channels === 1) return data[index];
  const p = index * channels;
  const a = data[p], b = data[p + 1], c = data[p + 2];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}

export function readCheckerDetail(image: CheckerImage, cell: CheckerCell): CheckerDetail {
  const { width, height } = image;
  const xs = cell.polygon.map(p => p.x);
  const ys = cell.polygon.map(p => p.y);
  const x = Math.max(0, Math.ceil(Math.min(...xs)));
  const y = Math.max(0, Math.ceil(Math.min(...ys)));
  const cropWidth = Math.min(width - 1, Math.floor(Math.max(...xs))) - x + 1;
  const cropHeight = Math.min(height - 1, Math.floor(Math.max(...ys))) - y + 1;
  const pixels = new Uint8Array(cropWidth * cropHeight);
  for (let r = 0; r < cropHeight; r++) {
    const start = (y + r) * width + x;
    for (let c = 0; c < cropWidth; c++) pixels[r * cropWidth + c] = intensityAt(image, start + c);
  }
  const interpolate = (px: number, py: number): number => {
    const ix = Math.floor(px), iy = Math.floor(py);
    const dx = px - ix, dy = py - iy;
    const i = iy * width + ix;
    const j = Math.min(ix + 1, width - 1) + iy * width;
    const down = iy + 1 < height ? width : 0;
    return (intensityAt(image, i) * (1 - dx) + intensityAt(image, j) * dx) * (1 - dy) +
      (intensityAt(image, i + down) * (1 - dx) + intensityAt(image, j + down) * dx) * dy;
  };
  const profile = (axis: "x" | "y") => {
    const other = axis === "x" ? "y" : "x";
    const center = cell.center;
    const limits: number[] = [];
    let a = cell.polygon[cell.polygon.length - 1];
    for (const b of cell.polygon) {
      if ((a[other] <= center[other]) !== (b[other] <= center[other])) {
        const t = (center[other] - a[other]) / (b[other] - a[other]);
        limits.push(a[axis] + (b[axis] - a[axis]) * t);
      }
      a = b;
    }
    const start = Math.ceil(Math.max(0, Math.min(...limits)) - center[axis]);
    const end = Math.floor(Math.min(axis === "x" ? width - 1 : height - 1, Math.max(...limits)) - center[axis]);
    const samples: CheckerDetail["xProfile"] = [];
    for (let offset = start; offset <= end; offset++) {
      samples.push({ offset, intensity: interpolate(
        center.x + (axis === "x" ? offset : 0),
        center.y + (axis === "y" ? offset : 0),
      ) });
    }
    return samples;
  };
  return { row: cell.row, column: cell.column, crop: { x, y, width: cropWidth, height: cropHeight, pixels },
    xProfile: profile("x"), yProfile: profile("y") };
}
