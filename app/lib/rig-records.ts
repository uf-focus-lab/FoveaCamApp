// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The solved rig written as today's Camera, Steering and Rig records, right at
// one working depth, and what they miss at every other. Ported from
// `to_records` of scripts/rig-solve.py.
// spec: docs/proposals/unified-calibration.md (7.1-7.4)

import type { ExtrinsicDataset } from "./camera-config.js";
import { leastSquares } from "./dense.js";
import { CORNER_OBJ_POINTS, transformPoints } from "./projection-geom.js";
import {
  add, apply, at, CENTER, column, EYE_AT, FRAME_SIZE, mirrorAt, mul, rotation, scale, V_UNIT,
  type Eye, type Mat3, type Vec3,
} from "./rig-model.js";
import { namedQuantities } from "./rig-solve.js";

const { atan, atan2, hypot, sqrt, max, abs } = Math;
type Pair = readonly [number, number];

/** The records' term orders: x³ x²y xy² y³ x² xy y² x y 1, and its quadratic tail. */
const cubic = ([x, y]: Pair) => [x ** 3, x * x * y, x * y * y, y ** 3, x * x, x * y, y * y, x, y, 1];
const quadratic = (p: Pair) => cubic(p).slice(4);
/** Rows of coefficients, one per output. */
const evaluate = (rows: readonly number[][], terms: readonly number[]) => rows.map(r => r.reduce((sum, c, i) => sum + c * terms[i]!, 0));
const transposed = (m: readonly number[][]) => m[0]!.map((_, j) => m.map(r => r[j]!));

/** Attitude and center of the camera an eye sees through its mirror. */
function virtualCamera(x: Float64Array, e: Eye, volts: Pair): { R: Mat3; C: Vec3 } {
  const v = (n: string) => x[at(`${e}.${n}`)]!, { M, n } = mirrorAt(x, e, volts, [0, 0]);
  const Re = rotation([v("rx"), v("ry"), v("rz")]), lever = add(apply(M, [v("ex"), v("ey"), -v("d")]), scale(n, 2 * v("s")));
  return { R: mul(Re, M), C: add([v("x"), v("y"), v("z")], apply(Re, lever)) };
}

/** mm on the plane at depth z that the frame center sees. */
export function gazeAt(x: Float64Array, e: Eye, volts: Pair, z: number): [number, number] {
  const { R, C } = virtualCamera(x, e, volts), g = column(R, 2), k = (z - C[2]) / g[2];
  return [C[0] + g[0] * k, C[1] + g[1] * k];
}

/** 3 x 3: fovea pixel to mm on the plane at depth z. */
function planeMap(x: Float64Array, e: Eye, volts: Pair, z: number): Mat3 {
  const { R, C } = virtualCamera(x, e, volts), r3: Vec3 = [R[6]!, R[7]!, R[8]!], f = x[EYE_AT[e] + 6]!, k = z - C[2];
  const row = (i: 0 | 1) => [0, 1, 2].map(j => k * R[3 * i + j]! + C[i] * r3[j]!);
  return mul([...row(0), ...row(1), ...r3], [1 / f, 0, -CENTER[0] / f, 0, 1 / f, -CENTER[1] / f, 0, 0, 1]);
}

/** `Geometry::eye` of lib/Motion: an eye's own angle to the wide direction (tangents) at depth z. */
export const kernelEye = ([tx, ty]: Pair, z: number, baselineMm: number, e: Eye): [number, number] =>
  [atan2(z * tx + ((e === "L" ? 1 : -1) * baselineMm) / 2, z), atan(ty)];

/** The point an eye's gaze turns about, mm in the rig frame: its pivot, moved
 *  by the camera's decentre and the mirror's surface offset. */
export function gazePivot(x: Float64Array, e: Eye): Vec3 {
  const { R, C } = virtualCamera(x, e, [0, 0]);
  return add(C, scale(column(R, 2), x[at(`${e}.d`)]!));
}

/** The wide direction (tangents) to give the kernel instead of `direction` so
 *  that records made for `workingMm` point eye `e` at depth z: where the eye's
 *  line through its pivot crosses the working plane, less the toe-in the kernel
 *  adds by itself. The direction itself at z = `workingMm`. */
export function throughPivot([tx, ty]: Pair, z: number, e: Eye, { pivot: [px, py, pz], baselineMm, workingMm }: { pivot: Vec3; baselineMm: number; workingMm: number }): [number, number] {
  const near = 1 / z, far = 1 / workingMm, side = ((e === "L" ? 1 : -1) * baselineMm) / 2, k = (1 - pz * far) / (1 - pz * near);
  return [px * far + (tx - px * near) * k + side * (far - near), py * far + (ty - py * near) * k];
}

export interface Size {
  rms: number;
  max: number;
}
function sizeOf(errors: readonly (readonly number[])[]): Size {
  const squares = errors.map(([a, b]) => a! * a! + b! * b!);
  return { rms: sqrt(squares.reduce((a, b) => a + b, 0) / squares.length), max: sqrt(squares.reduce((a, b) => max(a, b), 0)) };
}

export interface SteeringFields {
  /** Two rows of ten. */
  a2v: number[][];
  v2a: number[][];
  /** Nine rows of six. */
  a2h: number[][];
  magnification: number;
  drift: Pair;
}
export interface RigRecords {
  camera: { width: number; height: number; fx: number; fy: number; cx: number; cy: number; distortion: number[] };
  rig: { baselineMm: number };
  workingMm: number;
  steering: Record<Eye, SteeringFields>;
  /** What the records lose: `pointing` by depth, mrad; `a2h` at the frame's corners, px, the ignored radial term included. */
  error: Record<Eye, { v2aMrad: Size; a2hPx: Size; pointingMrad: Record<string, Size> }>;
}

/** How far the gaze of the volts the kernel sends to points in the `wide`
 *  directions at depth z misses them, mrad; `aim` may shift what the kernel is given. */
export function pointingError(x: Float64Array, { a2v }: Pick<SteeringFields, "a2v">, baselineMm: number, e: Eye, z: number, wide: readonly Pair[], volts: number,
                              aim: (direction: Pair) => Pair = d => d): Size {
  return sizeOf(wide.flatMap(w => {
    const sent = evaluate(a2v, cubic(kernelEye(aim(w), z, baselineMm, e))) as [number, number];
    if (max(abs(sent[0]), abs(sent[1])) > volts) return [];
    const [gx, gy] = gazeAt(x, e, sent, z);
    return [[(gx / z - w[0]) * 1e3, (gy / z - w[1]) * 1e3]];
  }));
}

/** The kernel only knows two pivots at (∓B/2, 0, 0). Its angle to a point at the
 *  working depth is paired with the volts whose gaze meets that point, so the
 *  pivots' height and depth are folded into A2V and V2A there. A2H maps the
 *  fovea to the fronto-parallel plane at that depth, in wide focal lengths
 *  times the magnification, its center on the frame's center. */
export function toRecords(x: Float64Array, { workingMm = 3000, volts = 150, grid = 25 } = {}): RigRecords {
  const v = (n: string) => x[at(n)]!, baselineMm = namedQuantities(x).baseline!, f = v("wide.f"), [width, height] = FRAME_SIZE;
  const side = Array.from({ length: grid }, (_, i) => -volts + (2 * volts * i) / (grid - 1)), V = side.flatMap(b => side.map((a): Pair => [a, b]));
  const corners = [[0, 0], [width, 0], [width, height], [0, height]] as const;
  const one = (e: Eye) => {
    const X = V.map(p => gazeAt(x, e, p, workingMm)), own = X.map(p => kernelEye([p[0] / workingMm, p[1] / workingMm], workingMm, baselineMm, e));
    const unit = cubic([1 / V_UNIT, 1 / V_UNIT]);
    const v2a = transposed(leastSquares(V.map(([a, b]) => cubic([a / V_UNIT, b / V_UNIT])), own).map((r, i) => r.map(c => c * unit[i]!)));
    const a2v = transposed(leastSquares(own.map(cubic), V.map(p => [...p])));
    const magnification = (v(`${e}.f`) * workingMm) / (workingMm - virtualCamera(x, e, [0, 0]).C[2]) / f, px = (f * magnification) / workingMm;
    const H = V.map((p, i) => {
      const h = mul([px, 0, CENTER[0] - px * X[i]![0], 0, px, CENTER[1] - px * X[i]![1], 0, 0, 1], planeMap(x, e, p, workingMm));
      return h.map(c => c / h[8]!);
    });
    const stored = V.map(p => evaluate(v2a, cubic(p)) as [number, number]);
    const a2h = transposed(leastSquares(stored.map(quadratic), H));

    const seen = (h: readonly number[], [a, b]: Pair): Pair => {
      const w = h[6]! * a + h[7]! * b + h[8]!;
      return [(h[0]! * a + h[1]! * b + h[2]!) / w, (h[3]! * a + h[4]! * b + h[5]!) / w];
    };
    const lost = stored.flatMap((p, i) => {
      const fitted = evaluate(a2h, quadratic(p));
      return corners.map(c => {
        const [a, b] = seen(fitted, c), [s, t] = seen(H[i]!, c), dx = c[0] - CENTER[0], dy = c[1] - CENTER[1], bend = v(`${e}.k`) * hypot(dx, dy) ** 2 / v(`${e}.f`) ** 2;
        return [a - s + dx * bend, b - t + dy * bend];
      });
    });
    const wide = X.map((p): Pair => [p[0] / workingMm, p[1] / workingMm]), fields: SteeringFields = { a2v, v2a, a2h, magnification, drift: [0, 0] };
    return {
      steering: fields,
      error: {
        v2aMrad: sizeOf(stored.map((p, i) => [(p[0] - own[i]![0]) * 1e3, (p[1] - own[i]![1]) * 1e3])), a2hPx: sizeOf(lost),
        pointingMrad: Object.fromEntries([1500, 2000, workingMm, 6000, 20000].map(z => [String(Math.trunc(z)), pointingError(x, fields, baselineMm, e, z, wide, volts)])),
      },
    };
  };
  const L = one("L"), R = one("R");
  return {
    camera: { width, height, fx: f, fy: f, cx: v("wide.cx"), cy: v("wide.cy"), distortion: [v("wide.k1"), v("wide.k2"), v("wide.p1"), v("wide.p2"), 0] },
    rig: { baselineMm }, workingMm, steering: { L: L.steering, R: R.steering }, error: { L: L.error, R: R.error },
  };
}

function inverse([a, b, c, d, e, f, g, h, i]: Mat3): Mat3 {
  const A = e! * i! - f! * h!, B = f! * g! - d! * i!, C = d! * h! - e! * g!, det = a! * A + b! * B + c! * C;
  return [A, c! * h! - b! * i!, b! * f! - c! * e!, B, a! * i! - c! * g!, c! * d! - a! * f!, C, b! * g! - a! * h!, a! * e! - b! * d!].map(v => v / det);
}

/** Object points of a datapoint: a unit marker, which sets center and scale, and a wide square around it, which holds the homography. */
const FACING = [...CORNER_OBJ_POINTS, ...CORNER_OBJ_POINTS.map(p => ({ x: 20 * p.x, y: 20 * p.y, z: 0 }))];
/** Marker sides from the camera to the marker, as `findPinholeProjection` takes it. */
const SIDES_AWAY = 1000;

/** The solved eye as datapoints of an Extrinsic record: what a marker facing the rig at the working depth would give at every
 *  mirror voltage. The record's loader fits them to the steering of `toRecords`. Computed, not captured. */
export function toExtrinsicDataset(x: Float64Array, e: Eye, { baselineMm, workingMm = 3000, volts = 150, grid = 13 }: { baselineMm: number; workingMm?: number; volts?: number; grid?: number }): ExtrinsicDataset {
  const f = x[at("wide.f")]!, cx = x[at("wide.cx")]!, cy = x[at("wide.cy")]!;
  const side = Array.from({ length: grid }, (_, i) => -volts + (2 * volts * i) / (grid - 1));
  return side.flatMap(b => side.map(a => {
    const [gx, gy] = gazeAt(x, e, [a, b], workingMm), [ax, ay] = kernelEye([gx / workingMm, gy / workingMm], workingMm, baselineMm, e);
    const angle = { x: ax, y: ay }, toFovea = inverse(planeMap(x, e, [a, b], workingMm));
    // Tangents from the wide camera; offsets on a plane that faces it are the same from both cameras.
    const seen = transformPoints(FACING, angle, SIDES_AWAY).map(r => ({ x: gx / workingMm + r.x / SIDES_AWAY, y: gy / workingMm + r.y / SIDES_AWAY }));
    return {
      angle, voltage: { x: a, y: b }, obj_points: FACING,
      img_points: seen.map(p => { const [u, v, w] = apply(toFovea, [p.x * workingMm, p.y * workingMm, 1]); return { x: u / w, y: v / w }; }),
      wide_img_points: seen.slice(0, 4).map(p => ({ x: f * p.x + cx, y: f * p.y + cy })),
    };
  }));
}
