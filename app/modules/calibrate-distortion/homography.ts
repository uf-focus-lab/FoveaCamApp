// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";

export type Size = { width: number; height: number };

/** The corners of a picture where a row-major 3×3 homography puts them; null when one of them has no place. */
export function warpedFrame(H: readonly number[], { width, height }: Size): Point2d[] | null {
  const corners = [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) => {
    const w = H[6]! * x! + H[7]! * y! + H[8]!;
    return w > 0 ? { x: (H[0]! * x! + H[1]! * y! + H[2]!) / w, y: (H[3]! * x! + H[4]! * y! + H[5]!) / w } : null;
  });
  return corners.every((corner) => corner !== null) ? (corners as Point2d[]) : null;
}
