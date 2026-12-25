// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Rect, Size } from "core/Geometry";
import { RECT } from "@lib/util/geometry";

/** The part of the wide frame a fovea at `zoom` sees around `at`, cut at the frame's edge. */
export function sliceRect(at: Point2d, frame: Size, zoom: number): Rect {
  const z = Math.max(1, zoom);
  const { x, y, width, height } = RECT.fromCenter(at, { width: frame.width / z, height: frame.height / z });
  const left = Math.max(0, Math.min(x, frame.width - 1)), top = Math.max(0, Math.min(y, frame.height - 1));
  return { x: left, y: top, width: Math.min(width, frame.width - left), height: Math.min(height, frame.height - top) };
}
