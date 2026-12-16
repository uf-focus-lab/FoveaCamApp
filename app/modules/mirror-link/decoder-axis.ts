// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { CheckerPoint } from "@lib/checker-decoder";

export function projectedDecoderAxis(
  points: readonly CheckerPoint[],
  origin: CheckerPoint,
  homography?: readonly number[],
): CheckerPoint | undefined {
  if (points.length < 2 || points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return;
  let xx = 0, xy = 0, yy = 0;
  for (const p of points) {
    const x = p.x - origin.x;
    const y = p.y - origin.y;
    xx += x * x;
    xy += x * y;
    yy += y * y;
  }
  const spread = Math.hypot(xx - yy, 2 * xy);
  if (spread < 1e-9 || spread < .75 * (xx + yy)) return;
  const direction = Math.atan2(2 * xy, xx - yy) / 2;
  let x = Math.cos(direction);
  let y = Math.sin(direction);
  if (homography?.length === 9) {
    const [a, b, c, d, e, f, g, h, i] = homography as readonly [number, number, number, number, number, number, number, number, number];
    // Inverse Jacobian of the nominal raw→rectified warp at the image center.
    const w = g * origin.x + h * origin.y + i;
    if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return;
    const u = (a * origin.x + b * origin.y + c) / w;
    const v = (d * origin.x + e * origin.y + f) / w;
    const j00 = a - u * g, j01 = b - u * h;
    const j10 = d - v * g, j11 = e - v * h;
    const det = j00 * j11 - j01 * j10;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return;
    [x, y] = [(j11 * x - j01 * y) * w / det, (j00 * y - j10 * x) * w / det];
  }
  const length = Math.hypot(x, y);
  return length > 0 && Number.isFinite(length) ? { x: x / length, y: y / length } : undefined;
}


/** The flip pipe vertically reflects marked triangle legs. SHM does not
 * carry that marker's identity here, so expose both possible image directions. */
export function decoderAxes(axis: CheckerPoint, flips: readonly boolean[]) {
  const reflected = { x: axis.x, y: -axis.y };
  if (!flips.some(Boolean)) return { primary: axis };
  if (flips.every(Boolean)) return { primary: reflected };
  if (Math.min(Math.abs(axis.x), Math.abs(axis.y)) <= .04) return { primary: axis };
  return { primary: axis, alternate: reflected };
}
