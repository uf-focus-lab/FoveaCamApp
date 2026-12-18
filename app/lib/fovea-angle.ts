// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Where a fovea pixel looks, as a wide-frame angle, for an eye held at a known
// own angle.
// spec: docs/spec/application/calibration.md#fovea-angle

import type { Point2d } from "core/Geometry";

export interface FoveaView {
  /** The eye's own angle (rad) the homography was taken at. */
  from: Point2d;
  /** Fovea-to-wide homography at `from`, row-major 3×3. */
  homography: ArrayLike<number>;
  /** Fovea frame center (px). */
  center: Point2d;
  /** Wide camera focal length (px). */
  focal: Point2d;
  /** Fovea↔wide magnification. */
  zoom: number;
}

/** The angle a fovea pixel looks at; null when it projects to infinity. */
export function foveaPixelAngle(view: FoveaView, pixel: Point2d): Point2d | null {
  const h = view.homography;
  const project = ({ x, y }: Point2d): Point2d | null => {
    const w = h[6]! * x + h[7]! * y + h[8]!;
    if (Math.abs(w) < 1e-9) return null;
    return { x: (h[0]! * x + h[1]! * y + h[2]!) / w, y: (h[3]! * x + h[4]! * y + h[5]!) / w };
  };
  const at = project(pixel), neutral = project(view.center);
  if (!at || !neutral) return null;
  const dx = (at.x - neutral.x) / (view.focal.x * view.zoom);
  const dy = (at.y - neutral.y) / (view.focal.y * view.zoom);
  return { x: Math.atan(Math.tan(view.from.x) + dx), y: Math.atan(Math.tan(view.from.y) + dy) };
}

/** A fovea pixel's angular offset from the eye's own angle. */
export function foveaPixelOffset(view: FoveaView, pixel: Point2d): Point2d | null {
  const at = foveaPixelAngle(view, pixel);
  return at && { x: at.x - view.from.x, y: at.y - view.from.y };
}
