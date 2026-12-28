// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The Preview step shows where the fits take the mirrors: at the edge when the target lies past it.
// spec: docs/spec/application/calibrate-extrinsic.md#wizard

import type { Point2d } from "core/Geometry";
import { EYES, type Eye, type Pos } from "@lib/eyes";
import { eyesShortBy, type EyeShort } from "@lib/mirror-refusal";
import { plannedMap, type SteeringFit } from "@lib/motion-calibration";

export function previewOf(asked: Record<Eye, Pos>, shortfall: Record<Eye, Pos>, fit: Record<Eye, SteeringFit>, toPixel: (angle: Point2d) => Point2d) {
  const pos = {} as Record<Eye, Pos>, cursor = {} as Record<Eye, Point2d>;
  for (const eye of EYES) {
    pos[eye] = { x: asked[eye].x - shortfall[eye].x, y: asked[eye].y - shortfall[eye].y };
    // Each volt back through V2A, for the overlay.
    cursor[eye] = toPixel(fit[eye].V2A.predict(pos[eye]));
  }
  const short: EyeShort = eyesShortBy(shortfall, { L: { volts: asked.L }, R: { volts: asked.R } }, { L: plannedMap(fit.L), R: plannedMap(fit.R) });
  return { short, preview: { pos, cursor_l: cursor.L, cursor_r: cursor.R } };
}
