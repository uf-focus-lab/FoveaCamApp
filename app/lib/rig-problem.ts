// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The normal equations of a calibration capture, the unknowns of each platform
// pose eliminated, and the first values they start from.
// spec: docs/proposals/unified-calibration.md (6.1)

import { cholesky, Definite, forward, backward, median, smallestSingularVector } from "./dense.js";
import {
  add, apply, at, AXES, column, columnsOf, cross, dot, EYE_AT, EYES, GEAR, mul, platformAt, POSE, projection, rotation, rotationVector, scale, sub,
  T_AT, targetAt, TARGETS_AT, transpose, V_UNIT, VISIT, WARP_AT, FULL_STEP, type Mat3, type Projection, type RigCapture, type RigFrame, type Vec3,
} from "./rig-model.js";

const { abs, max, min, sqrt, hypot, cos, PI } = Math;

/** Normalized residual beyond which the cost grows straight. */
const HUBER = 2.5;
/** px */
const SIGMA_FLOOR = 0.02;

// ---- priors ------------------------------------------------------------------------

/** Mirror tilt at V_UNIT, rad. */
export const GAIN = (V_UNIT * 1e-3) / 2;
const INCIDENCE = 31 * (PI / 180);
export const POSE_SIGMA = [0.3e-3, 0.3e-3, 0.05e-3, 0.05, 0.05, 0.05];
export const FREE_POSE_SIGMA = [1, 1, 1, 1e3, 1e3, 1e3];
type Carrier = Pick<RigCapture, "platform" | "fullStep">;
/** The larger of the platform's own full motor step and `FULL_STEP`: play stays, however fine the step. */
export const stepOf = ({ fullStep = 0 }: Pick<RigCapture, "fullStep">) => max(fullStep, FULL_STEP);
/** A platform's angles are a prior: known to the same part of a full step as `POSE_SIGMA`; its three motors share the roll as well. */
export function poseSigmaOf({ platform, fullStep }: Carrier): readonly number[] {
  if (!platform) return FREE_POSE_SIGMA;
  if (fullStep === undefined) return POSE_SIGMA;
  const angle = (POSE_SIGMA[0]! * stepOf({ fullStep })) / FULL_STEP;
  return [angle, angle, angle, ...POSE_SIGMA.slice(3)];
}
/** Placements that no pose with platform angles saw. */
export function looseOf(frames: readonly RigFrame[]): Set<number> {
  const loose = new Set(frames.filter(f => f.byHand).map(f => f.placement));
  for (const f of frames) if (!f.byHand) loose.delete(f.placement);
  return loose;
}
/** 0.02 mrad of gaze, as mirror tilt: measured on the rig. */
export const VISIT_SIGMA = [0.01e-3, 0.01e-3 / cos(INCIDENCE)];

export type Prior = { mean: Float64Array; sigma: Float64Array };

/** Start and prior: what the drawings say, broadly. */
function drawings(placements: number): Prior {
  const mean = new Float64Array(targetAt(placements)), sigma = mean.slice();
  const set = (name: string, m: number, s: number) => { mean[at(name)] = m; sigma[at(name)] = s; };
  for (const [n, m, s] of [["f", 3200, 100], ["cx", 720, 40], ["cy", 540, 40], ["k1", -0.1, 0.3], ["k2", 0, 3], ["p1", 0, 0.01], ["p2", 0, 0.01]] as const) set(`wide.${n}`, m, s);
  sigma.fill(0.5, WARP_AT, WARP_AT + 7);
  for (const n of ["pan.x", "pan.z", "tilt.y", "tilt.z"]) set(n, 0, 0.05);
  set("pan.qx", 0, 100); set("pan.qz", -40, 100); set("tilt.qy", 0, 100); set("tilt.qz", -40, 100);
  for (const n of GEAR) set(n, 0, 1.3e-3);
  for (const e of EYES) {
    const side = e === "L" ? -1 : 1, eye = (n: string, m: number, s: number) => set(`${e}.${n}`, m, s);
    for (const n of ["rx", "ry", "rz"]) eye(n, 0, 0.05);
    eye("x", 100 * side, 30); eye("y", 0, 30); eye("z", 20, 30); eye("f", 28800, 900); eye("k", 0, 5);
    eye("incidence", INCIDENCE, 0.1); eye("fold", side < 0 ? 0 : PI, 0.1); eye("d", 40, 20); eye("ex", 0, 1); eye("ey", 0, 1); eye("s", 0, 0.5);
    sigma.fill(0.01, EYE_AT[e] + T_AT, EYE_AT[e] + T_AT + 18);
    eye("Tx0", -side * GAIN, 0.02); eye("Ty1", -side * GAIN, 0.02);
  }
  for (let k = 0; k < placements; k++) { sigma.fill(1, targetAt(k), targetAt(k) + 3); sigma.fill(1e4, targetAt(k) + 3, targetAt(k) + 6); }
  return { mean, sigma };
}


/** The prior of a capture; without a platform its axes and the target are frozen, for the poses are free. So is the target of a `loose` placement. */
export function priorOf(placements: number, platform: boolean, loose: Iterable<number> = []): Prior {
  const prior = drawings(placements);
  for (const k of loose) prior.sigma.fill(0, targetAt(k), targetAt(k) + 6);
  if (!platform) {
    for (const n of [...AXES, ...GEAR]) prior.sigma[at(n)] = 0;
    prior.sigma.fill(0, TARGETS_AT);
    prior.mean[at("pan.qz")] = prior.mean[at("tilt.qz")] = 0;
  }
  return prior;
}

// ---- least squares ------------------------------------------------------------------

/** One pose's own unknowns: its six, then two per mirror visit. */
interface Block {
  pose: number;
  visits: number[];
  frames: number[];
  byHand: boolean;
}
export interface State {
  x: Float64Array;
  own: Float64Array[];
}
interface PoseEquations {
  size: number;
  H: Float64Array;
  /** size x shared */
  cross: Float64Array;
  g: Float64Array;
}
interface Equations {
  /** Shared x shared, over the free unknowns. */
  H: Float64Array;
  g: Float64Array;
  poses: PoseEquations[];
}

const huberCost = (s: number, k: number) => (s <= k ? (s * s) / 2 : k * s - (k * k) / 2);
const huberWeight = (s: number, k: number) => (s <= k ? 1 : k / s);
/** px, of a dot of the frame. */
export const sigmaOf = (f: RigFrame) => max(f.sigma, SIGMA_FLOOR);

interface FitOptions {
  /** Which shared unknowns move. */
  free: Uint8Array;
  huber?: number;
  cameras?: string;
  movePoses?: boolean;
  /** Converged when nothing moves by more than this many of its own conditional sigmas. */
  tolerance?: number;
  limit?: number;
  /** The curvature of the Huber cost: near the minimum it converges at once;
   *  elsewhere the reweighted one, which is larger, is safer. */
  exact?: boolean;
  /** The poses that count; default all. */
  only?: ReadonlySet<number>;
}

/** The normal equations of a capture, its poses eliminated. */
export class Problem {
  readonly blocks: Block[] = [];
  readonly used: Uint8Array[];
  readonly blockOf: number[] = [];
  /** Where a frame's two visit numbers sit in its block, or -1. */
  readonly visitAt: number[] = [];
  private readonly spare = { N: new Float64Array(20 * 20), h: new Float64Array(20), du: new Float64Array(20), dv: new Float64Array(20), uv: new Float64Array(2) };

  constructor(readonly half: readonly [number, number], readonly frames: RigFrame[], readonly prior: Prior, readonly poseSigma: readonly number[]) {
    this.used = frames.map(f => new Uint8Array(f.dots.length / 4).fill(1));
    const poses = new Map<number, Set<number>>(), byHand = new Set(frames.filter(f => f.byHand).map(f => f.pose));
    for (const f of frames) {
      if (!poses.has(f.pose)) poses.set(f.pose, new Set());
      if (f.visit >= 0) poses.get(f.pose)!.add(f.visit);
    }
    const index = new Map<number, number>();
    for (const [pose, visits] of [...poses].sort(([a], [b]) => a - b)) {
      index.set(pose, this.blocks.length);
      this.blocks.push({ pose, visits: [...visits].sort((a, b) => a - b), frames: [], byHand: byHand.has(pose) });
    }
    frames.forEach((f, i) => {
      const b = index.get(f.pose)!;
      this.blocks[b]!.frames.push(i);
      this.blockOf.push(b);
      this.visitAt.push(f.visit < 0 ? -1 : POSE + VISIT * this.blocks[b]!.visits.indexOf(f.visit));
    });
  }

  zero = (): Float64Array[] => this.blocks.map(b => new Float64Array(POSE + VISIT * b.visits.length));

  view({ x, own }: State, i: number): Projection {
    const pose = own[this.blockOf[i]!]!, v = this.visitAt[i]!;
    return projection(x, this.half, this.frames[i]!, pose, v < 0 ? undefined : pose.subarray(v, v + VISIT));
  }

  /** Normalized distance of every dot of a frame. */
  residuals(state: State, i: number): Float64Array {
    const { dots } = this.frames[i]!, view = this.view(state, i), s = 1 / sigmaOf(this.frames[i]!), { uv } = this.spare;
    return Float64Array.from({ length: dots.length / 4 }, (_, n) => {
      view.point(dots[4 * n]!, dots[4 * n + 1]!, uv);
      return sqrt((dots[4 * n + 2]! - uv[0]!) ** 2 + (dots[4 * n + 3]! - uv[1]!) ** 2) * s;
    });
  }

  private ownSigma = (k: number, block: number) => (k < POSE ? (this.blocks[block]!.byHand ? FREE_POSE_SIGMA : this.poseSigma)[k]! : VISIT_SIGMA[(k - POSE) % VISIT]!);

  cost(state: State, { free, huber = HUBER, cameras = "CLR" }: FitOptions): number {
    let total = 0;
    for (let i = 0; i < free.length; i++) if (free[i]) total += ((state.x[i]! - this.prior.mean[i]!) / this.prior.sigma[i]!) ** 2 / 2;
    this.frames.forEach((f, i) => {
      if (!cameras.includes(f.camera)) return;
      const used = this.used[i]!, r = this.residuals(state, i);
      for (let n = 0; n < r.length; n++) if (used[n]) total += huberCost(r[n]!, huber);
    });
    state.own.forEach((own, b) => own.forEach((v, k) => { total += huberCost(abs(v) / this.ownSigma(k, b), HUBER); }));
    return total;
  }

  /** A frame's own equations in its small basis: 2 rows per dot fold into `N` and `h`. */
  private accumulate(view: Projection, i: number, huber: number, exact: boolean): boolean {
    const { dots } = this.frames[i]!, used = this.used[i]!, K = view.basis, s = 1 / sigmaOf(this.frames[i]!), { N, h, du, dv, uv } = this.spare;
    N.fill(0); h.fill(0);
    let any = false;
    for (let n = 0; n < used.length; n++) {
      if (!used[n]) continue;
      any = true;
      view.rows(dots[4 * n]!, dots[4 * n + 1]!, uv, du, dv);
      const ru = (dots[4 * n + 2]! - uv[0]!) * s, rv = (dots[4 * n + 3]! - uv[1]!) * s, far = sqrt(ru * ru + rv * rv);
      const w = huberWeight(far, huber) * s;
      for (let a = 0; a < K; a++) h[a]! += w * (du[a]! * ru + dv[a]! * rv);
      let uu = w * s, uvw = 0, vv = uu;
      if (exact && far > huber) {                              // beyond the limit the cost is straight along r
        const eu = ru / far, ev = rv / far;
        vv = uu * eu * eu; uvw = -uu * eu * ev; uu *= ev * ev;
      }
      for (let a = 0; a < K; a++) {
        const p = uu * du[a]! + uvw * dv[a]!, q = uvw * du[a]! + vv * dv[a]!;
        for (let b = a; b < K; b++) N[a * K + b]! += p * du[b]! + q * dv[b]!;
      }
    }
    for (let a = 0; a < K; a++) for (let b = 0; b < a; b++) N[a * K + b] = N[b * K + a]!;
    return any;
  }

  normal(state: State, { free, huber = HUBER, cameras = "CLR", movePoses = true, exact = false, only }: FitOptions): Equations {
    const S = state.x.length, H = new Float64Array(S * S), g = new Float64Array(S);
    const poses = this.blocks.map((b): PoseEquations => {
      const size = POSE + VISIT * b.visits.length;
      return { size, H: new Float64Array(size * size), cross: new Float64Array(size * S), g: new Float64Array(size) };
    });
    this.frames.forEach((f, i) => {
      if (!cameras.includes(f.camera) || (only && !only.has(f.pose))) return;
      const view = this.view(state, i);
      if (!this.accumulate(view, i, huber, exact)) return;
      const { N, h } = this.spare, K = view.basis, B = view.moves, rows = B.length / K, columns = columnsOf(f.camera, f.placement), m = columns.length;
      const p = poses[this.blockOf[i]!]!, own = [0, 1, 2, 3, 4, 5, this.visitAt[i]!, this.visitAt[i]! + 1];
      const NB = new Float64Array(K);
      for (let a = 0; a < rows; a++) {
        NB.fill(0);
        let ga = 0;
        for (let k = 0; k < K; k++) {
          const b = B[a * K + k]!;
          if (b === 0) continue;
          ga += b * h[k]!;
          for (let j = 0; j < K; j++) NB[j]! += b * N[k * K + j]!;
        }
        const local = a >= m, to = local ? own[a - m]! : columns[a]!;
        if (local) p.g[to]! += ga; else g[to]! += ga;
        for (let b = 0; b <= a; b++) {
          let v = 0;
          for (let k = 0; k < K; k++) v += NB[k]! * B[b * K + k]!;
          if (!local) { H[to * S + columns[b]!]! += v; if (a !== b) H[columns[b]! * S + to]! += v; }
          else if (b < m) p.cross[to * S + columns[b]!]! += v;
          else { const o = own[b - m]!; p.H[to * p.size + o]! += v; if (a !== b) p.H[o * p.size + to]! += v; }
        }
      }
    });
    const index = indices(free), n = index.length, { mean, sigma } = this.prior;
    const small = new Float64Array(n * n), gradient = new Float64Array(n);
    index.forEach((i, a) => {
      index.forEach((j, b) => { small[a * n + b] = H[i * S + j]!; });
      small[a * n + a]! += 1 / sigma[i]! ** 2;
      gradient[a] = g[i]! - (state.x[i]! - mean[i]!) / sigma[i]! ** 2;
    });
    poses.forEach((p, b) => {
      const own = state.own[b]!, crossed = new Float64Array(p.size * n);
      for (let k = 0; k < p.size; k++) {
        const s = this.ownSigma(k, b), w = huberWeight(abs(own[k]!) / s, HUBER) / s ** 2;
        p.H[k * p.size + k]! += w; p.g[k]! -= w * own[k]!;
        index.forEach((i, a) => { crossed[k * n + a] = p.cross[k * S + i]!; });
      }
      p.cross = crossed;
    });
    return { H: small, g: gradient, poses: movePoses ? poses : [] };
  }

  /** Gauss-Newton; a step that raises the cost is halved (the priors keep the
   *  equations definite, so its direction is always downhill). */
  *fit(state: State, options: FitOptions): Generator<void, { state: State; good: boolean }> {
    const free = options.free.map((v, i) => (v && this.prior.sigma[i]! > 0 ? 1 : 0)), o = { ...options, free }, { tolerance = 1e-7, limit = 60 } = options;
    const index = indices(free);
    let cost = this.cost(state, o), last = Infinity;
    for (let iteration = 0; iteration < limit; iteration++) {
      const equations = this.normal(state, o), n = index.length;
      const diagonals = equations.poses.map(p => Float64Array.from({ length: p.size }, (_, k) => sqrt(p.H[k * p.size + k]!)));
      const { A, b, halves } = reduce(equations);
      const step = n ? new Definite(A, n).solve(b) : b;
      let moved = 0;
      step.forEach((d, i) => { moved = max(moved, abs(d) * sqrt(equations.H[i * n + i]!)); });
      const own = halves.map(({ L, size, Z, z }, p) => {
        const d = Float64Array.from({ length: size }, (_, k) => {
          let v = z[k]!;
          for (let j = 0; j < n; j++) v -= Z[k * n + j]! * step[j]!;
          return v;
        });
        backward(L, size, d);
        d.forEach((v, k) => { moved = max(moved, abs(v) * diagonals[p]![k]!); });
        return d;
      });
      const good = moved < tolerance || (moved > last / 2 && moved < 1e-4);   // tiny steps that stop shrinking are rounding
      last = moved;
      let next: State | undefined, value = 0;
      for (let t = 1, halving = 0; halving < 12; halving++, t /= 2) {
        const x = state.x.slice();
        index.forEach((i, a) => { x[i]! += t * step[a]!; });
        const trial = { x, own: own.length ? state.own.map((v, p) => v.map((w, k) => w + t * own[p]![k]!)) : state.own };
        value = this.cost(trial, o);
        if (value <= cost * (1 + 1e-12)) { next = trial; break; }
      }
      if (!next) return { state, good };
      state = next; cost = value;
      yield;
      if (good) return { state, good };
    }
    return { state, good: false };
  }

  /** Least squares, then Huber with a limit that follows the median residual
   *  down: a limit far below the residuals of a rough start would only crawl. */
  *settle(state: State, free: Uint8Array, cameras: string, movePoses: boolean): Generator<void, State> {
    for (let huber = Infinity; ;) {
      ({ state } = yield* this.fit(state, { free, huber, cameras, movePoses, tolerance: 0.1, limit: 12 }));
      if (huber === HUBER || !movePoses) return state;       // with the poses fixed the mirror's own error is the residual
      huber = max(HUBER, min(3 * this.medianResidual(state, cameras), huber / 2));
    }
  }

  medianResidual(state: State, cameras: string): number {
    return median(this.frames.flatMap((f, i) => (cameras.includes(f.camera) ? [...this.residuals(state, i)].filter((_, n) => this.used[i]![n]) : [])));
  }

  *finish(state: State, free: Uint8Array): Generator<void, { state: State; good: boolean }> {
    ({ state } = yield* this.fit(state, { free, tolerance: 1e-2 }));
    return yield* this.fit(state, { free, exact: true });
  }

  /** Of all shared unknowns, zero rows for the frozen ones; and one more linear step
   *  from here, which is zero at the solution unless only some poses count. */
  covariance(state: State, only?: ReadonlySet<number>): { covariance: Float64Array; step: Float64Array } {
    const free = Uint8Array.from(this.prior.sigma, s => (s > 0 ? 1 : 0)), index = indices(free), n = index.length, S = state.x.length;
    const covariance = new Float64Array(S * S), step = new Float64Array(S), { A, b } = reduce(this.normal(state, { free, only }));
    const equations = new Definite(A, n), small = equations.inverse(), move = equations.solve(b);
    index.forEach((i, a) => {
      step[i] = move[a]!;
      index.forEach((j, c) => { covariance[i * S + j] = small[a * n + c]!; });
    });
    return { covariance, step };
  }
}

const indices = (free: Uint8Array): number[] => [...free.keys()].filter(i => free[i]);

/** Schur complement: the shared step's equations, and the half-solved ones of
 *  each pose (H = L Lᵀ, Z = L⁻¹ cross, z = L⁻¹ g). Overwrites `equations.poses`. */
function reduce({ H, g, poses }: Equations) {
  const A = H.slice(), b = g.slice(), n = g.length;
  const halves = poses.map(({ size, H: L, cross: Z, g: z }) => {
    cholesky(L, size); forward(L, size, Z, n); forward(L, size, z);
    for (let k = 0; k < size; k++) {
      const row = k * n;
      for (let i = 0; i < n; i++) {
        const v = Z[row + i]!;
        if (v === 0) continue;
        b[i]! -= v * z[k]!;
        for (let j = i; j < n; j++) A[i * n + j]! -= v * Z[row + j]!;
      }
    }
    return { size, L, Z, z };
  });
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) A[i * n + j] = A[j * n + i]!;
  return { A, b, halves };
}

// ---- first values ----------------------------------------------------------------------

/** The rotation nearest to a matrix with a positive determinant. */
function nearestRotation(m: Mat3): Mat3 {
  for (let i = 0; i < 30; i++) {
    const [a, b, c] = [0, 1, 2].map(j => column(m, j)) as [Vec3, Vec3, Vec3], bc = cross(b, c), ca = cross(c, a), ab = cross(a, b), d = dot(a, bc);
    m = m.map((v, k) => (v + [bc, ca, ab][k % 3]![(k / 3) | 0]! / d) / 2);
  }
  return m;
}

/** Pose of the target in the camera from one wide frame, by its homography. */
export function planePose({ dots }: Pick<RigFrame, "dots">, [F, cx, cy]: Vec3): { R: Mat3; t: Vec3 } {
  const n = dots.length / 4, S = 200, keep = new Float64Array(n).fill(1);
  const points = Array.from({ length: n }, (_, i) => ({ x: dots[4 * i]! / S, y: dots[4 * i + 1]! / S, u: (dots[4 * i + 2]! - cx) / F, v: (dots[4 * i + 3]! - cy) / F }));
  const rows = points.flatMap(({ x, y, u, v }) => [[x, y, 1, 0, 0, 0, -u * x, -u * y, -u], [0, 0, 0, x, y, 1, -v * x, -v * y, -v]]);
  let h: number[] = [];
  for (let pass = 0; pass < 12; pass++) {                     // reweighted: a wrong dot must not tilt the plane
    h = smallestSingularVector(Array.from({ length: 9 }, (_, j) => Float64Array.from(rows, (r, i) => keep[i >> 1]! * r[j]!)));
    const miss = points.map(({ x, y, u, v }) => {
      const w = h[6]! * x + h[7]! * y + h[8]!;
      return hypot((h[0]! * x + h[1]! * y + h[2]!) / w - u, (h[3]! * x + h[4]! * y + h[5]!) / w - v);
    });
    const floor = max(median(miss), 1e-6);
    miss.forEach((m, i) => { keep[i] = 1 / max(m, floor); });
    const most = max(...keep);
    keep.forEach((k, i) => { keep[i] = k / most; });
  }
  let a: Vec3 = [h[0]! / S, h[3]! / S, h[6]! / S], b: Vec3 = [h[1]! / S, h[4]! / S, h[7]! / S];
  const s = (2 / (hypot(...a) + hypot(...b))) * Math.sign(h[8]!);
  a = scale(a, s); b = scale(b, s);
  const c = cross(a, b);
  return { R: nearestRotation([a[0], b[0], c[0], a[1], b[1], c[1], a[2], b[2], c[2]]), t: [h[2]! * s, h[5]! * s, h[8]! * s] };
}

const lensOf = (x: Float64Array): Vec3 => [x[0]!, x[1]!, x[2]!];

/** Puts a placement's target where one wide frame sees it, pose errors taken as zero. */
export function placeTarget(x: Float64Array, mean: Float64Array, f: RigFrame): void {
  const { R, t } = planePose(f, lensOf(x)), P = platformAt(x, f.command, new Float64Array(POSE)), p = targetAt(f.placement);
  const Rp = transpose(P.Rp), Rt = transpose(P.Rt), before = add(apply(Rt, sub(t, P.qt)), P.qt);
  const values = [...rotationVector(mul(Rp, mul(Rt, R))), ...add(apply(Rp, sub(before, P.qp)), P.qp)];
  x.set(values, p); mean.set(values, p);
}

/** The six numbers of a pose without a platform, from its wide frame. */
export function handHeld(f: RigFrame, x: Float64Array): number[] {
  const { R, t } = planePose(f, lensOf(x)), p = targetAt(f.placement);
  const M = mul(R, transpose(rotation([x[p]!, x[p + 1]!, x[p + 2]!])));      // Rz(-roll) Rx(-tilt) Ry(-pan)
  return [Math.atan2(M[6]!, M[8]!), Math.asin(max(-1, min(1, -M[7]!))), Math.atan2(M[1]!, M[4]!), ...sub(apply(M, [x[p + 3]!, x[p + 4]!, x[p + 5]!]), t)];
}

/** The most central wide frame of a placement, of those with platform angles when there are any. */
export function centralFrame(frames: readonly RigFrame[], placement: number): RigFrame | undefined {
  let best: RigFrame | undefined;
  for (const f of frames) {
    if (f.camera !== "C" || f.placement !== placement || f.dots.length < 16 || (f.byHand && best && !best.byHand)) continue;
    if (best?.byHand && !f.byHand) best = undefined;
    const [pan, tilt] = f.command, closer = best && hypot(pan, tilt) - hypot(best.command[0], best.command[1]);
    if (closer === undefined || closer < 0 || (closer === 0 && f.pose < best!.pose)) best = f;
  }
  return best;
}
