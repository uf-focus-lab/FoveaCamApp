// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a self-calibration run says about the steering fit itself: a smooth
// field of pointing error over the mirror angle, one per eye. It is shown,
// never applied or stored.
// spec: docs/spec/application/calibration.md#pointing-error-map

import type { Point2d } from "core/Geometry";
import { insideOutline, type PointingError } from "./drift-solve.js";

/** Points per side of the drawn field. */
export const MAP_SIDE = 7;
/** Terms of a quadratic in two angles; fewer poses than one more leave nothing to check it with. */
const TERMS = 6;
/** Pull of every coefficient to 0, in poses: the field stays small where no pose holds it. */
const PULL = 0.3;

export type EyeErrorMap = {
  /** Root mean square over the poses of the pointing error the drift leaves, rad. */
  measured: number;
  /** Of the fitted field at the same poses, rad: root mean square and the largest. */
  rms: number;
  peak: number;
  /** What taking the field out would leave at the poses it was fitted to, and at each pose from a fit to the others, rad. */
  left: number;
  heldOut: number;
  /** The field on the grid, rad, wide-frame axes, row by row from the top left; null outside the poses' outline. */
  x: (number | null)[];
  y: (number | null)[];
};

export type PointingErrorMap = {
  /** Points per row and column, spread evenly over ± `field`. */
  side: number;
  /** Half spans, rad. */
  field: Point2d;
  L: EyeErrorMap;
  R: EyeErrorMap;
};

const dot = (a: readonly number[], b: readonly number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
const rms = (errors: readonly Point2d[]) => Math.sqrt(errors.reduce((sum, { x, y }) => sum + x * x + y * y, 0) / errors.length);

/** Solves the symmetric positive definite `a · c = b` in place. */
function solve(a: number[][], b: number[]): number[] {
  const n = b.length;
  for (let k = 0; k < n; k++)
    for (let i = k + 1; i < n; i++) {
      const f = a[i]![k]! / a[k]![k]!;
      for (let j = k; j < n; j++) a[i]![j]! -= f * a[k]![j]!;
      b[i]! -= f * b[k]!;
    }
  for (let k = n - 1; k >= 0; k--) {
    for (let j = k + 1; j < n; j++) b[k]! -= a[k]![j]! * b[j]!;
    b[k]! /= a[k]![k]!;
  }
  return b;
}

function eyeMap(errors: readonly PointingError[], field: Point2d): EyeErrorMap {
  const terms = ({ x, y }: Point2d) => { const u = x / field.x, v = y / field.y; return [1, u, v, u * u, u * v, v * v]; };
  const fit = (from: readonly PointingError[]) => {
    const rows = from.map(e => terms(e.angle));
    const of = (axis: "x" | "y") => solve(
      Array.from({ length: TERMS }, (_, i) => Array.from({ length: TERMS }, (_, j) => rows.reduce((sum, r) => sum + r[i]! * r[j]!, i === j ? PULL : 0))),
      Array.from({ length: TERMS }, (_, i) => rows.reduce((sum, r, n) => sum + r[i]! * from[n]!.error[axis], 0)));
    const cx = of("x"), cy = of("y");
    return (at: Point2d): Point2d => ({ x: dot(cx, terms(at)), y: dot(cy, terms(at)) });
  };
  const all = fit(errors), fitted = errors.map(e => all(e.angle));
  const minus = ({ error }: PointingError, p: Point2d) => ({ x: error.x - p.x, y: error.y - p.y });
  const inside = insideOutline(errors.map(e => e.angle));
  const step = (i: number) => (2 * i) / (MAP_SIDE - 1) - 1;
  const grid = Array.from({ length: MAP_SIDE ** 2 }, (_, i) => {
    const at = { x: step(i % MAP_SIDE) * field.x, y: step(Math.floor(i / MAP_SIDE)) * field.y };
    return inside(at) ? all(at) : null;
  });
  return {
    measured: rms(errors.map(e => e.error)),
    rms: rms(fitted),
    peak: Math.max(...fitted.map(({ x, y }) => Math.hypot(x, y))),
    left: rms(errors.map((e, i) => minus(e, fitted[i]!))),
    heldOut: rms(errors.map((e, i) => minus(e, fit(errors.filter((_, j) => j !== i))(e.angle)))),
    x: grid.map(p => p && p.x),
    y: grid.map(p => p && p.y),
  };
}

/** Both eyes' field, or null from too few poses to check one. */
export function pointingErrorMap(errors: readonly PointingError[], field: Point2d): PointingErrorMap | null {
  const of = (eye: "L" | "R") => errors.filter(e => e.eye === eye), L = of("L"), R = of("R");
  return L.length > TERMS && R.length > TERMS ? { side: MAP_SIDE, field, L: eyeMap(L, field), R: eyeMap(R, field) } : null;
}
