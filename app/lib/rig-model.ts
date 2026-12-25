// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Where a dot of the calibration target lands in the wide camera and in the two
// foveas. Ported from scripts/rig-solve.py, whose header has the equations.
// mm and rad, x right, y down, z forward; the rig frame is the wide camera.
// spec: docs/proposals/unified-calibration.md (2.1-2.6)

const { sin, cos, hypot, atan2, PI } = Math;

export type Camera = "C" | "L" | "R";
export type Eye = "L" | "R";
export const EYES = ["L", "R"] as const;
export const FRAME_SIZE = [1440, 1080] as const;
/** The fovea's principal point. */
export const CENTER = [720, 540] as const;

/** The dots one camera saw at one pose; a board mounted apart is a placement and a frame of its own. */
export type PlatformTurn = readonly [pan: number, tilt: number, roll?: number];

export interface RigFrame {
  camera: Camera;
  placement: number;
  pose: number;
  /** Mirror visit, shared by nothing else; -1 for the wide camera. */
  visit: number;
  /** Where the platform says it stands: pan, tilt and, when it tells, roll, rad. */
  command: PlatformTurn;
  /** The platform's angles count for nothing here, as when a hand moved the display; `command` is then 0. */
  byHand?: boolean;
  /** Settled mirror voltage; null for the wide camera. */
  volts: readonly [number, number] | null;
  /** Of a dot, mm; 0 for a marker corner. */
  radius: number;
  /** px, of one dot. */
  sigma: number;
  /** Four numbers per dot: x, y on the target (mm), u, v in the raw frame (px). */
  dots: Float64Array;
}

/** What set the millimetres. */
export type ScaleSource = "display" | "board" | "baseline" | "assumed";

export interface RigCapture {
  /** Half the panel, mm: where the surface terms are 1. */
  half: readonly [number, number];
  scale: ScaleSource;
  baselineMm: number | null;
  platform: boolean;
  /** One full motor step of the platform, rad; undefined when it does not tell. */
  fullStep?: number;
  frames: RigFrame[];
}

// ---- the unknowns -------------------------------------------------------------

/** T is a cubic of volts over this. */
export const V_UNIT = 155;
/** Platform angle of one full motor step, rad. */
export const FULL_STEP = (1.8 / 6) * (PI / 180);
/** Turns of the joint pulley and of the motor pulley per joint turn. */
const GEAR_HARMONICS = [1, 6] as const;
const WIDE = ["f", "cx", "cy", "k1", "k2", "p1", "p2"] as const;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const EYE = ["rx", "ry", "rz", "x", "y", "z", "f", "k", "incidence", "fold", "d", "ex", "ey", "s",
  ...range(9).map(m => `Tx${m}`), ...range(9).map(m => `Ty${m}`)];
export const AXES = ["pan.x", "pan.z", "pan.qx", "pan.qz", "tilt.y", "tilt.z", "tilt.qy", "tilt.qz"];
export const GEAR = ["pan", "tilt"].flatMap(a => GEAR_HARMONICS.flatMap(h => [`gear.${a}.${h}s`, `gear.${a}.${h}c`]));
export const TARGET = ["rx", "ry", "rz", "x", "y", "z"];

export const WIDE_AT = 0;
export const EYE_AT: Record<Eye, number> = { L: WIDE.length, R: WIDE.length + EYE.length };
export const WARP_AT = EYE_AT.R + EYE.length;
const AXES_AT = WARP_AT + 7;
const GEAR_AT = AXES_AT + AXES.length;
export const TARGETS_AT = GEAR_AT + GEAR.length;
export const targetAt = (placement: number) => TARGETS_AT + TARGET.length * placement;
/** Of an eye's unknowns, from its first. */
export const INCIDENCE_AT = 8, T_AT = 14;

const COMMON_NAMES = [...WIDE.map(n => `wide.${n}`), ...EYES.flatMap(e => EYE.map(n => `${e}.${n}`)), ...range(7).map(m => `warp${m}`), ...AXES, ...GEAR];
export const parameterNames = (placements: number): string[] =>
  [...COMMON_NAMES, ...range(placements).flatMap(k => TARGET.map(n => `target${k}.${n}`))];
const COMMON_AT = new Map(COMMON_NAMES.map((n, i) => [n, i]));
/** Index of an unknown that every capture has. */
export const at = (name: string): number => COMMON_AT.get(name)!;

const span = (first: number, n: number) => range(n).map(i => first + i);
/** The shared unknowns a frame depends on, in the order of the rows of `Projection.moves`. */
export function columnsOf(camera: Camera, placement: number): number[] {
  return [...(camera === "C" ? span(WIDE_AT, WIDE.length) : span(EYE_AT[camera], EYE.length)),
    ...span(WARP_AT, 7 + AXES.length + GEAR.length), ...span(targetAt(placement), TARGET.length)];
}

// ---- 3 x 3, row by row ----------------------------------------------------------

export type Mat3 = number[];
export type Vec3 = [number, number, number];
export const IDENTITY: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export const mul = (a: Mat3, b: Mat3): Mat3 => {
  const c = new Array<number>(9);
  for (let i = 0; i < 9; i += 3) for (let j = 0; j < 3; j++) c[i + j] = a[i]! * b[j]! + a[i + 1]! * b[3 + j]! + a[i + 2]! * b[6 + j]!;
  return c;
};
export const apply = (m: Mat3, [x, y, z]: Vec3): Vec3 =>
  [m[0]! * x + m[1]! * y + m[2]! * z, m[3]! * x + m[4]! * y + m[5]! * z, m[6]! * x + m[7]! * y + m[8]! * z];
export const transpose = (m: Mat3): Mat3 => [m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const column = (m: Mat3, j: number): Vec3 => [m[j]!, m[3 + j]!, m[6 + j]!];

/** 1 + a [v] + b [v]²: every rotation and its derivative has this form. */
const series = ([x, y, z]: Vec3, a: number, b: number): Mat3 => [
  1 - b * (y * y + z * z), b * x * y - a * z, b * x * z + a * y,
  b * x * y + a * z, 1 - b * (x * x + z * z), b * y * z - a * x,
  b * x * z - a * y, b * y * z + a * x, 1 - b * (x * x + y * y)];
const turn = (axis: Vec3, angle: number) => series(axis, sin(angle), 1 - cos(angle));
export function rotation(r: Vec3): Mat3 {
  const a = hypot(...r);
  return a < 1e-12 ? series(r, 1, 0) : turn(scale(r, 1 / a), a);
}
/** d rotation(r) X = (J dr) × rotation(r) X. */
function leftJacobian(r: Vec3): Mat3 {
  const a = hypot(...r);
  return a < 1e-5 ? series(r, 1 / 2, 1 / 6) : series(r, (1 - cos(a)) / a ** 2, (a - sin(a)) / a ** 3);
}
export function rotationVector(R: Mat3): Vec3 {
  const v: Vec3 = [(R[7]! - R[5]!) / 2, (R[2]! - R[6]!) / 2, (R[3]! - R[1]!) / 2];
  const s = hypot(...v), c = (R[0]! + R[4]! + R[8]! - 1) / 2;
  return s < 1e-12 ? v : scale(v, atan2(s, c) / s);
}
const X_AXIS: Vec3 = [1, 0, 0], Y_AXIS: Vec3 = [0, 1, 0], Z_AXIS: Vec3 = [0, 0, 1];

// ---- the parts of the rig ---------------------------------------------------------

/** The unit vector along `main + a·first + b·second` and its derivatives by a and b. */
function axisOf(main: Vec3, first: Vec3, second: Vec3, a: number, b: number) {
  const v = add(main, add(scale(first, a), scale(second, b))), n = hypot(...v), e = scale(v, 1 / n);
  const by = (d: Vec3) => scale(sub(d, scale(e, dot(e, d))), 1 / n);
  return { e, by: [by(first), by(second)] as const };
}

export const panAxis = (x: ArrayLike<number>) => axisOf(Y_AXIS, X_AXIS, Z_AXIS, x[AXES_AT]!, x[AXES_AT + 1]!);
export const tiltAxis = (x: ArrayLike<number>) => axisOf(X_AXIS, Y_AXIS, Z_AXIS, x[AXES_AT + 4]!, x[AXES_AT + 5]!);
/** A point on each axis. */
export const panFoot = (x: ArrayLike<number>): Vec3 => [x[AXES_AT + 2]!, 0, x[AXES_AT + 3]!];
export const tiltFoot = (x: ArrayLike<number>): Vec3 => [0, x[AXES_AT + 6]!, x[AXES_AT + 7]!];

const gearTerms = (angle: number) => GEAR_HARMONICS.flatMap(h => [sin(h * angle), cos(h * angle) - 1]);

/** The turns of one pose. Its six numbers: pan, tilt, roll, play x y z. */
export function platformAt(x: ArrayLike<number>, command: PlatformTurn, pose: ArrayLike<number>) {
  const ep = panAxis(x), et = tiltAxis(x), terms = [gearTerms(command[0]), gearTerms(command[1])] as const;
  const gear = (a: 0 | 1) => terms[a].reduce((sum, t, i) => sum + t * x[GEAR_AT + 4 * a + i]!, 0);
  const pan = command[0] + gear(0) + pose[0]!, tilt = command[1] + gear(1) + pose[1]!;
  return { ep, et, terms, pan, tilt, qp: panFoot(x), qt: tiltFoot(x),
    Rp: turn(ep.e, -pan), Rt: turn(et.e, -tilt), Rz: turn(Z_AXIS, -((command[2] ?? 0) + pose[2]!)) };
}

/** The nine terms of T at a voltage. */
export function voltTerms([vx, vy]: readonly [number, number]): number[] {
  const x = vx / V_UNIT, y = vy / V_UNIT;
  return [x, y, x * x, x * y, y * y, x ** 3, x * x * y, x * y * y, y ** 3];
}

const reflect = (n: Vec3): Mat3 => range(9).map(i => (i % 4 === 0 ? 1 : 0) - 2 * n[(i / 3) | 0]! * n[i % 3]!);

/** The mirror of an eye: the folding rotation M, the normal n, and how the
 *  incidence, the fold and the two tilts move them (M turns by `turns`, in its own axes). */
export function mirrorAt(x: ArrayLike<number>, e: Eye, volts: readonly [number, number], error: ArrayLike<number>) {
  const p = EYE_AT[e], m = voltTerms(volts);
  const tilt = (a: 0 | 1) => m.reduce((sum, t, i) => sum + t * x[p + T_AT + 9 * a + i]!, 0) + error[a]!;
  const ty = tilt(0), tx = tilt(1), sy = sin(ty), cy = cos(ty), sx = sin(tx), cx = cos(tx);
  const Rf = turn(Z_AXIS, x[p + INCIDENCE_AT + 1]!), B = mul(Rf, turn(Y_AXIS, x[p + INCIDENCE_AT]!));
  const n0 = column(B, 2), n = apply(B, [sy, sx * cy, cx * cy]);
  const flat = reflect(n0), tilted = reflect(n), hinge = column(Rf, 1), still: Vec3 = [0, 0, 0];
  const moves: [Vec3, Vec3][] = [[cross(hinge, n0), cross(hinge, n)], [cross(Z_AXIS, n0), cross(Z_AXIS, n)],
    [still, apply(B, [cy, -sx * sy, -cx * sy])], [still, apply(B, [0, cx * cy, -sx * cy])]];
  return {
    M: mul(tilted, flat), n, terms: m, normals: moves.map(([, dn]) => dn),
    turns: moves.map(([d0, dn]) => add(scale(cross(n, dn), -2), scale(apply(tilted, cross(n0, d0)), 2))),
  };
}

// ---- projection ------------------------------------------------------------------

/** Pose numbers, and those of a mirror visit. */
export const POSE = 6, VISIT = 2;
/** The basis every derivative of a frame is written in: a turn and a shift of
 *  the target in the rig frame, the lens, the seven surface terms. */
export const basisSize = (camera: Camera) => 6 + (camera === "C" ? WIDE.length : 2) + 7;

/** One frame's projection. `point` maps a dot to its pixel; `rows` also gives
 *  the pixel's derivative in the basis; `moves` has what each unknown (the
 *  frame's columns, then its pose's six, then its visit's two) is in that basis. */
export interface Projection {
  camera: Camera;
  basis: number;
  /** One row of `basis` numbers per unknown. */
  moves: Float64Array;
  /** Pixel of the dot (x, y) into `out[0..1]`; `lift` is mm off the panel's surface. */
  point(x: number, y: number, out: Float64Array, lift?: number): void;
  /** Depth of the last point in the rig frame, mm. */
  readonly z: number;
  /** Pixel into `out`, its derivatives into `du` and `dv`. */
  rows(x: number, y: number, out: Float64Array, du: Float64Array, dv: Float64Array): void;
}

type View = Pick<RigFrame, "camera" | "placement" | "command" | "volts" | "radius">;
const NONE = new Float64Array(VISIT);

export function projection(x: Float64Array, half: readonly [number, number], f: View, pose: ArrayLike<number>, visit: ArrayLike<number> = NONE): Projection {
  const wide = f.camera === "C", P = platformAt(x, f.command, pose), target = targetAt(f.placement);
  const rk: Vec3 = [x[target]!, x[target + 1]!, x[target + 2]!], tk: Vec3 = [x[target + 3]!, x[target + 4]!, x[target + 5]!];
  const play: Vec3 = [pose[3]!, pose[4]!, pose[5]!];
  // Rig frame position of the point that is 0 after the tilt, after the pan, on the target.
  const afterTilt = sub(apply(P.Rz, P.qt), play), RzRt = mul(P.Rz, P.Rt);
  const afterPan = add(apply(RzRt, sub(P.qp, P.qt)), afterTilt), R0 = mul(RzRt, P.Rp);
  const origin = add(apply(R0, sub(tk, P.qp)), afterPan), A = mul(R0, rotation(rk)), normal = column(A, 2);

  const lens = wide ? WIDE_AT : EYE_AT[f.camera as Eye] + 6;
  let T = IDENTITY, t: Vec3 = [0, 0, 0];
  let eye: { Re: Mat3; pivot: Vec3; r: Vec3; s: number; mirror: ReturnType<typeof mirrorAt> } | undefined;
  if (f.camera !== "C") {
    const p = EYE_AT[f.camera], r: Vec3 = [x[p]!, x[p + 1]!, x[p + 2]!], pivot: Vec3 = [x[p + 3]!, x[p + 4]!, x[p + 5]!];
    const Re = rotation(r), mirror = mirrorAt(x, f.camera, f.volts!, visit), s = x[p + 13]!, back = transpose(mirror.M);
    T = mul(back, transpose(Re));
    t = sub(sub(scale(apply(T, pivot), -1), scale(apply(back, mirror.n), 2 * s)), [x[p + 11]!, x[p + 12]!, -x[p + 10]!]);
    eye = { Re, pivot, r, s, mirror };
  }
  const tilted = apply(T, normal), bend = f.radius ** 2;
  const bx = -bend * tilted[2] * tilted[0], by = -bend * tilted[2] * tilted[1], bz = bend * (1 - tilted[2] ** 2);
  const [a0, a1, a2, a3, a4, a5, a6, a7, a8] = A as [number, number, number, number, number, number, number, number, number];
  const [ox, oy, oz] = origin, [nx, ny, nz] = normal, [hx, hy] = half;
  const [t0, t1, t2, t3, t4, t5, t6, t7, t8] = T as [number, number, number, number, number, number, number, number, number];
  const [tx, ty, tz] = t;
  const w0 = x[WARP_AT]!, w1 = x[WARP_AT + 1]!, w2 = x[WARP_AT + 2]!, w3 = x[WARP_AT + 3]!, w4 = x[WARP_AT + 4]!, w5 = x[WARP_AT + 5]!, w6 = x[WARP_AT + 6]!;
  const F = x[lens]!, cx = wide ? x[1]! : CENTER[0], cy = wide ? x[2]! : CENTER[1];
  const k1 = wide ? x[3]! : x[lens + 1]!, k2 = wide ? x[4]! : 0, p1 = wide ? x[5]! : 0, p2 = wide ? x[6]! : 0;

  // The point in the rig frame and in the camera, kept between the two halves of `rows`.
  let X = 0, Y = 0, Z = 0, u = 0, v = 0, iz = 0, r2 = 0, a = 0, b = 0;
  const point = (px: number, py: number, out: Float64Array, lift = 0) => {
    const e = px / hx, g = py / hy;
    const w = e * e * (w0 + e * w3 + g * w4) + g * g * (w2 + e * w5 + g * w6) + e * g * w1 + lift;
    X = a0 * px + a1 * py + a2 * w + ox; Y = a3 * px + a4 * py + a5 * w + oy; Z = a6 * px + a7 * py + a8 * w + oz;
    let qx = t0 * X + t1 * Y + t2 * Z + tx, qy = t3 * X + t4 * Y + t5 * Z + ty, qz = t6 * X + t7 * Y + t8 * Z + tz;
    if (bend) { const i = 1 / qz; qx -= bx * i; qy -= by * i; qz -= bz * i; }
    iz = 1 / qz; u = qx * iz; v = qy * iz; r2 = u * u + v * v;
    const d = 1 + r2 * (k1 + k2 * r2);
    a = u * d + 2 * p1 * u * v + p2 * (r2 + 2 * u * u); b = v * d + p1 * (r2 + 2 * v * v) + 2 * p2 * u * v;
    out[0] = F * a + cx; out[1] = F * b + cy;
  };
  const row = (into: Float64Array, d0: number, d1: number, d2: number) => {
    const x_ = d0 * t0 + d1 * t3 + d2 * t6, y_ = d0 * t1 + d1 * t4 + d2 * t7, z_ = d0 * t2 + d1 * t5 + d2 * t8;
    into[0] = Y * z_ - Z * y_; into[1] = Z * x_ - X * z_; into[2] = X * y_ - Y * x_;
    into[3] = x_; into[4] = y_; into[5] = z_;
    return x_ * nx + y_ * ny + z_ * nz;
  };
  const rows = (px: number, py: number, out: Float64Array, du: Float64Array, dv: Float64Array) => {
    point(px, py, out);
    const d = 1 + r2 * (k1 + k2 * r2), h = k1 + 2 * k2 * r2, s = F * iz;
    const au = d + 2 * u * u * h + 2 * p1 * v + 6 * p2 * u, av = 2 * u * v * h + 2 * p1 * u + 2 * p2 * v, bv = d + 2 * v * v * h + 6 * p1 * v + 2 * p2 * u;
    const nu = row(du, s * au, s * av, -s * (au * u + av * v)), nv = row(dv, s * av, s * bv, -s * (av * u + bv * v));
    let i = 8;
    du[6] = a; dv[6] = b;
    if (wide) {
      du[7] = 1; du[8] = 0; du[9] = F * u * r2; du[10] = F * u * r2 * r2; du[11] = 2 * F * u * v; du[12] = F * (r2 + 2 * u * u);
      dv[7] = 0; dv[8] = 1; dv[9] = F * v * r2; dv[10] = F * v * r2 * r2; dv[11] = F * (r2 + 2 * v * v); dv[12] = 2 * F * u * v;
      i = 13;
    } else { du[7] = F * u * r2; dv[7] = F * v * r2; }
    const e = px / hx, g = py / hy;
    du[i] = nu * e * e; du[i + 1] = nu * e * g; du[i + 2] = nu * g * g; du[i + 3] = nu * e * e * e; du[i + 4] = nu * e * e * g; du[i + 5] = nu * e * g * g; du[i + 6] = nu * g * g * g;
    dv[i] = nv * e * e; dv[i + 1] = nv * e * g; dv[i + 2] = nv * g * g; dv[i + 3] = nv * e * e * e; dv[i + 4] = nv * e * e * g; dv[i + 5] = nv * e * g * g; dv[i + 6] = nv * g * g * g;
  };

  let moves: Float64Array | undefined;
  const K = basisSize(f.camera);
  const derive = () => {
    const m = columnsOf(f.camera, f.placement).length, B = new Float64Array((m + POSE + (wide ? 0 : VISIT)) * K);
    let i = 0;
    const lensRow = (k: number) => { B[i++ * K + 6 + k] = 1; };
    const shift = (d: Vec3, s = 1) => { for (let j = 0; j < 3; j++) B[i * K + 3 + j] = d[j]! * s; i++; };
    /** Turn w about the rig frame point c, plus a shift, times s. */
    const about = (w: Vec3, c: Vec3, d: Vec3 = [0, 0, 0], s = 1) => {
      const l = cross(c, w);
      for (let j = 0; j < 3; j++) { B[i * K + j] = w[j]! * s; B[i * K + 3 + j] = (l[j]! + d[j]!) * s; }
      i++;
    };
    const visits: (() => void)[] = [];
    if (!eye) for (let k = 0; k < WIDE.length; k++) lensRow(k);
    else {
      const { Re, pivot, r, s, mirror } = eye, J = leftJacobian(r), T_ = transpose(T), n = apply(Re, mirror.n);
      for (let j = 0; j < 3; j++) about(scale(column(J, j), -1), pivot);
      for (let j = 0; j < 3; j++) { const d: Vec3 = [0, 0, 0]; d[j] = -1; shift(d); }
      lensRow(0); lensRow(1);
      const center = add(pivot, scale(n, 2 * s));
      const mirrorMove = (k: number, by = 1) => about(apply(Re, mirror.turns[k]!), center, scale(apply(Re, mirror.normals[k]!), -2 * s), by);
      mirrorMove(0); mirrorMove(1);
      shift(column(T_, 2)); shift(column(T_, 0), -1); shift(column(T_, 1), -1); shift(n, -2);
      for (const k of [2, 3]) for (const term of mirror.terms) mirrorMove(k, term);
      visits.push(() => mirrorMove(2), () => mirrorMove(3));
    }
    for (let k = 0; k < 7; k++) lensRow(K - 13 + k);
    const line = (R: Mat3, angle: number, { e, by }: ReturnType<typeof panAxis>, own: Mat3, center: Vec3, foot: readonly [number, number]) => {
      for (const k of by) about(apply(R, add(scale(k, sin(-angle)), scale(cross(e, k), 1 - cos(angle)))), center);
      for (const j of foot) shift(sub(column(R, j), column(mul(R, own), j)));
    };
    line(RzRt, P.pan, P.ep, P.Rp, afterPan, [0, 2]);
    line(P.Rz, P.tilt, P.et, P.Rt, afterTilt, [1, 2]);
    const pan = scale(apply(RzRt, P.ep.e), -1), tilt = scale(apply(P.Rz, P.et.e), -1);
    for (const g of P.terms[0]) about(pan, afterPan, undefined, g);
    for (const g of P.terms[1]) about(tilt, afterTilt, undefined, g);
    const J = mul(R0, leftJacobian(rk));
    for (let j = 0; j < 3; j++) about(column(J, j), origin);
    for (let j = 0; j < 3; j++) shift(column(R0, j));
    about(pan, afterPan); about(tilt, afterTilt); about([0, 0, -1], scale(play, -1));
    for (let j = 0; j < 3; j++) { const d: Vec3 = [0, 0, 0]; d[j] = -1; shift(d); }
    for (const add of visits) add();
    return B;
  };
  return { camera: f.camera, basis: K, get moves() { return (moves ??= derive()); }, get z() { return Z; }, point, rows };
}
