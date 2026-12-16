// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Pos } from "@lib/controller-codec";
import type { VoltagePair } from "@modules/mirror-link/periodic";

export type AnglePair = { left: Pos; right: Pos };
export type Calibration = Record<"L" | "R", (point: Pos) => Pos>;

// The two fitted maps are not exact inverses. Refine the seed so the first
// compiled sample reproduces the held DAC pose without a jump.
function angleAt(v: Pos, convert: (p: Pos) => Pos, seed: Pos = { x: 0, y: 0 }): Pos {
  let { x, y } = seed;
  const h = 1e-6;
  for (let i = 0; i < 12; i++) {
    const p = convert({ x, y });
    const dx = v.x - p.x, dy = v.y - p.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 1e-8) return { x, y };
    const u = convert({ x: x + h, y }), w = convert({ x, y: y + h });
    const a = u.x - p.x, b = w.x - p.x, c = u.y - p.y, d = w.y - p.y;
    const det = a * d - b * c;
    if (!det) break;
    x += h * (d * dx - b * dy) / det;
    y += h * (a * dy - c * dx) / det;
  }
  throw new Error("Held pose outside angular calibration");
}

export function angularPose(v: VoltagePair, forward: Calibration, inverse?: Calibration): AnglePair {
  return {
    left: angleAt(v.left, forward.L, inverse?.L(v.left)),
    right: angleAt(v.right, forward.R, inverse?.R(v.right)),
  };
}

export function smoothStep(t: number) {
  return t ** 3 * (10 - 15 * t + 6 * t ** 2);
}
