// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Size } from "core/Geometry";

/** The largest size of `frame`'s shape inside `box`. */
export function containRect(box: Size, frame: Size): Size | null {
  if (!(box.width && box.height && frame.width && frame.height)) return null;
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  return { width: frame.width * scale, height: frame.height * scale };
}

/** A pointer position in the frame's coordinates, held at its edges. */
export function framePoint(pointer: Point2d, canvas: { left: number; top: number } & Size, frame: Size): Point2d {
  const along = (at: number, length: number, size: number) => Math.min(size, Math.max(0, length ? (at / length) * size : 0));
  return {
    x: along(pointer.x - canvas.left, canvas.width, frame.width),
    y: along(pointer.y - canvas.top, canvas.height, frame.height),
  };
}
