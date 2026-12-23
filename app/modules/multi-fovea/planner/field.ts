// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Size } from "core/Geometry";
import type { TargetDefinition } from "./targets";
import type { Eye } from "@lib/eyes";

type Eyes = TargetDefinition["eyes"];
export type RollingField = {
  center: Point2d;
  focal: Point2d;
  footprint: Record<Eye, Size>;
  /** Full angular field of view of each fovea sensor, in radians. */
  foveaFov?: Partial<Record<Eye, Point2d>>;
  /** Horizontal focal length of each fovea, in its frame's pixels. */
  foveaFocalPx?: Partial<Record<Eye, number>>;
  radii: Record<Eye, number[]>;
};

// Sample the connected region around neutral aim. Each ray stops at the
// wide sensor edge or the first differential-axis limit, whichever comes first.
export function steeringField(
  frame: Size, center: Point2d, focal: Point2d, footprint: RollingField["footprint"],
  volts: Record<Eye, (angle: Point2d) => Point2d>, voltageLimit: number,
): RollingField {
  const rays = 192;
  // Leave 0.1% for interpolation between rays. The planner checks the exact voltages.
  const trace = (eye: Eye) => Array.from({ length: rays }, (_, i) => {
    const theta = 2 * Math.PI * i / rays;
    const x = Math.cos(theta), y = Math.sin(theta);
    const edge = (d: number, c: number, f: number, size: number) =>
      d === 0 ? Infinity : Math.atan(((d > 0 ? size : 0) - c) / f) / d;
    let hi = Math.min(edge(x, center.x, focal.x, frame.width), edge(y, center.y, focal.y, frame.height));
    let lo = 0;
    while (hi - lo > 1e-9) {
      const r = (lo + hi) / 2;
      const v = volts[eye]({ x: r * x, y: r * y });
      if (Math.max(Math.abs(v.x), Math.abs(v.y)) <= voltageLimit * 0.999) lo = r;
      else hi = r;
    }
    return lo;
  });
  return { center, focal, footprint, radii: { L: trace("L"), R: trace("R") } };
}

export function reach(field: RollingField, eyes: Eyes | "either", theta: number) {
  const { L, R } = field.radii;
  const u = (theta / (2 * Math.PI) + 1) % 1 * L.length;
  const i = Math.floor(u), t = u - i;
  // Intersect the ray with the same perimeter segment used by scan clipping.
  const step = 2 * Math.PI / L.length;
  const at = (r: number[]) => {
    const a = r[i], b = r[(i + 1) % L.length];
    if (t === 0) return a;
    return a && b ? a * b * Math.sin(step) / (b * Math.sin((1 - t) * step) + a * Math.sin(t * step)) : 0;
  };
  if (eyes === "either") return Math.max(at(L), at(R));
  return eyes === "stereo" ? Math.min(at(L), at(R)) : at(field.radii[eyes]);
}

export function inField(field: RollingField, eyes: Eyes | "either", angle: Point2d) {
  return Math.hypot(angle.x, angle.y) <= reach(field, eyes, Math.atan2(angle.y, angle.x)) + 1e-9;
}

/** Keep the request on its bearing while limiting its radius to the eye's field. */
export function clipToField(field: RollingField, eye: Eyes | "either", angle: Point2d): Point2d {
  const radius = Math.hypot(angle.x, angle.y);
  if (!Number.isFinite(radius)) return angle;
  const limit = reach(field, eye, Math.atan2(angle.y, angle.x));
  if (radius <= limit) return angle;
  return { x: angle.x * limit / radius, y: angle.y * limit / radius };
}
