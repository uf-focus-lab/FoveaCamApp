// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Drift of both eyes from scene features seen by all three cameras: robust
// weighted least squares over equations that hold at any depth. Ported from
// scripts/drift-selfcal.py, which it matches on test/fixtures/drift-solve.json.
// No runtime imports: the rig analysis runs this file with plain node.
// spec: docs/spec/application/calibration.md#drift-equations

import type { Point2d } from "core/Geometry";
import type { EyeDrifts, PointingDrift } from "./pointing-drift.js";

type Eye = "L" | "R";
const EYES = ["L", "R"] as const;
const { abs, hypot, max, min, sqrt, tan } = Math;

/** One feature in one fovea. Two samples of one `pose` and `feature`, one per eye, are the same scene point. */
export interface MatchSample {
  pose: number;
  feature: number;
  eye: Eye;
  /** Raw own angle of the mirror, rad, no drift. */
  angle: Point2d;
  /** Offset from the fovea's frame center after the calibrated homography, over the fovea focal length. */
  offset: Point2d;
  /** Direction in the undistorted wide view, tangent per axis; the same in both samples of a feature. */
  wide: Point2d;
  /** Scales the sample's information; default 1. */
  weight?: number;
  /** 1 / Z of the feature and its sigma, 1/mm, when its range is known. */
  inverseRange?: { value: number; sigma: number };
}

/** `gaze` and `vergence` are the mean and the difference L − R of the pan offsets. */
export const DRIFT_PARAMETERS = ["gaze", "vergence", "tiltL", "tiltR", "rollL", "rollR"] as const;
export type DriftParameter = (typeof DRIFT_PARAMETERS)[number];
/** `weak`: the noise alone leaves it open. `inconsistent`: the noise would pin it, but subsets of the data disagree about it. */
export type Verdict = "pinned" | "inconsistent" | "weak";

export interface DriftNoise {
  /** One match in the wide view, tangent. */
  wide: number;
  /** One match in a fovea, tangent. */
  fovea: number;
  /** A mirror's own error at one pose, rad per axis. */
  pose: number;
}
export const DRIFT_NOISE: DriftNoise = { wide: 0.25 / 3200, fovea: 0.5 / 28800, pose: 0.3e-3 };

export interface SolveOptions {
  baselineMm: number;
  noise?: DriftNoise;
  /** Zero-mean prior on every drift, rad: an unobservable parameter stays at 0 with an honest sigma. */
  prior?: number;
  /** Sigma of the error all known inverse ranges share, 1/mm: one tape measured them. */
  rangeSigma?: number;
  /** Half spans of the directions the poses were drawn from, rad; with it `coverage` is measured and judged. */
  field?: Point2d;
}
const PRIOR_RAD = 10e-3;

/** The sigma a parameter needs to be pinned, rad. */
export const PINNED_SIGMA: Record<DriftParameter, number> = {
  gaze: 0.2e-3, vergence: 0.2e-3, tiltL: 0.2e-3, tiltR: 0.2e-3, rollL: 1e-3, rollR: 1e-3,
};
/** Largest change one apply may make, rad. */
export const MAX_CHANGE: Record<DriftParameter, number> = {
  gaze: 10e-3, vergence: 10e-3, tiltL: 10e-3, tiltR: 10e-3, rollL: 20e-3, rollR: 20e-3,
};
export const MIN_POSES = 6;
export const MIN_FEATURES = 20;
export const MIN_INLIER_RATIO = 0.5;
/** Part of the field the outline of an eye's poses must enclose. */
export const MIN_COVERAGE = 0.25;
/** A feature further than this many sigma from the model does not count. */
const INLIER_SIGMA = 4;

export type ParameterEstimate = {
  /** rad */
  value: number;
  /** The larger of what the noise leaves open and the spread across subsets of the data. */
  sigma: number;
  verdict: Verdict;
};

export type Residual = {
  pose: number;
  feature: number;
  eye: Eye;
  wide: Point2d;
  /** Model minus wide direction, tangent; x is the mean of both eyes, 0 where one eye saw the feature. */
  before: Point2d;
  after: Point2d;
  inlier: boolean;
};

export interface DriftEstimate {
  parameters: Record<DriftParameter, ParameterEstimate>;
  /** Of the noise alone, in the order of `DRIFT_PARAMETERS`. */
  covariance: number[][];
  /** True over assumed fovea-to-wide magnification, per eye. */
  magnification: Record<Eye, { value: number; sigma: number }>;
  poses: number;
  features: number;
  inlierRatio: number;
  /** Part of `field` inside the outline of each eye's poses; null without a `field`. */
  coverage: Record<Eye, number> | null;
}

/** What one pose's matches leave of an eye's pointing once the drift is taken out. */
export interface PointingError {
  pose: number;
  eye: Eye;
  /** Raw own angle, rad. */
  angle: Point2d;
  /** The eye looks this much further than fit and drift say, rad. Only the mean of both eyes' x can be seen: both carry it. */
  error: Point2d;
}

export interface DriftSolution extends DriftEstimate {
  residuals: Residual[];
  pointing: PointingError[];
}

export type DriftFaultCode = "drift_unobservable" | "drift_jump" | "matches_disagree";
/** What `drift_unobservable` lacks. */
export type DriftRequirement = "poses" | "features" | "coverage" | "parameters";
export type DriftFault = {
  code: DriftFaultCode;
  message: string;
  requirement?: DriftRequirement;
};

// ---- small dense linear algebra ------------------------------------------------

const zeros = (rows: number, cols: number): number[][] => Array.from({ length: rows }, () => new Array<number>(cols).fill(0));

/** Inverse of a symmetric positive definite matrix. */
function inverse(m: number[][]): number[][] {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...row.map((_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (abs(a[r]![c]!) > abs(a[pivot]![c]!)) pivot = r;
    [a[c], a[pivot]] = [a[pivot]!, a[c]!];
    const row = a[c]!, scale = row[c]!;
    for (let j = c; j < 2 * n; j++) row[j]! /= scale;
    for (let r = 0; r < n; r++) {
      const factor = a[r]![c]!;
      if (r === c || factor === 0) continue;
      for (let j = c; j < 2 * n; j++) a[r]![j]! -= factor * row[j]!;
    }
  }
  return a.map(row => row.slice(n));
}

const times = (m: number[][], v: number[]): number[] => m.map(row => row.reduce((sum, x, i) => sum + x * v[i]!, 0));

// ---- the equations ---------------------------------------------------------------

/** Unknowns per eye: pointing x, pointing y, turn, and the error of the fovea's assumed magnification.
 *  The last is solved so that it bends nothing else. */
const K = 4;
const N = 2 * K;
/** The equations keep the turn apart: that of the image in place of `turn`, that of the field swept by the mirror last. */
const FREE = K + 1;
const M = 2 * FREE;
const [IMAGE, FIELD] = [2, 4];
/** A rigid drift in those unknowns: both turns are one. */
const rigid = (drift: readonly number[]): number[] => [0, K].flatMap(e => [...drift.slice(e, e + K), drift[e + IMAGE]!]);
/** A pose's own mirror errors: L x, L y, R x, R y. */
const OWN = 4;

/** `DRIFT_PARAMETERS` from the unknowns. */
const COMBINE = [
  [0.5, 0, 0, 0, 0.5, 0, 0, 0],
  [1, 0, 0, 0, -1, 0, 0, 0],
  [0, 1, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 1, 0, 0],
  [0, 0, 1, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 1, 0],
];

interface Feature {
  id: number;
  wide: Point2d;
  seen: Partial<Record<Eye, MatchSample>>;
}

interface Row {
  b: number;
  a: number[];
  own: number[];
}

/** The eye's ray at zero drift and its derivative by the eye's unknowns. */
function ray({ angle, offset }: MatchSample) {
  const tx = tan(angle.x), ty = tan(angle.y);
  return {
    n: [tx + offset.x, ty + offset.y] as const,
    d: [[1 + tx * tx, 0, -offset.y, offset.x, -ty], [0, 1 + ty * ty, offset.x, offset.y, tx]] as const,
  };
}

/** Equations `b + a·drift + own·error = 0` of one feature, whitened. */
function rowsOf({ wide, seen }: Feature, baselineMm: number, noise: DriftNoise): Row[] {
  const rows: Row[] = [];
  const add = (axis: 0 | 1, b: number, parts: Partial<Record<Eye, number>>, sigma: number, rays: Partial<Record<Eye, ReturnType<typeof ray>>>) => {
    const s = 1 / sigma, a = new Array<number>(M).fill(0), own = new Array<number>(OWN).fill(0);
    for (const [e, eye] of EYES.entries()) {
      const part = parts[eye];
      if (part === undefined) continue;
      const d = rays[eye]!.d[axis];
      for (let k = 0; k < FREE; k++) a[FREE * e + k] = part * d[k]! * s;
      own[2 * e + axis] = part * d[axis]! * s;
    }
    rows.push({ b: b * s, a, own });
  };
  const { L, R } = seen;
  const weight = min(L?.weight ?? 1, R?.weight ?? 1);
  const scale = 1 / sqrt(weight), w = noise.wide * scale, f = noise.fovea * scale;
  const range = L?.inverseRange ?? R?.inverseRange;
  if (L && R) {
    const rays = { L: ray(L), R: ray(R) }, l = rays.L.n, r = rays.R.n;
    const mean = hypot(w, f / Math.SQRT2);
    add(1, r[1] - l[1], { L: -1, R: 1 }, f * Math.SQRT2, rays);
    add(1, (l[1] + r[1]) / 2 - wide.y, { L: 0.5, R: 0.5 }, mean, rays);
    add(0, (l[0] + r[0]) / 2 - wide.x, { L: 0.5, R: 0.5 }, mean, rays);
    if (range) add(0, l[0] - r[0] - baselineMm * range.value, { L: 1, R: -1 }, hypot(f * Math.SQRT2, baselineMm * range.sigma), rays);
  } else {
    const eye = L ? "L" : "R", sample = (L ?? R)!, rays = { [eye]: ray(sample) }, { n } = rays[eye]!;
    add(1, n[1] - wide.y, { [eye]: 1 }, hypot(w, f), rays);
    if (range) {
      const shift = ((eye === "L" ? 1 : -1) * baselineMm) / 2;
      add(0, n[0] - wide.x - shift * range.value, { [eye]: 1 }, hypot(w, f, shift * range.sigma), rays);
    }
  }
  return rows;
}

interface PoseRows {
  pose: number;
  features: Feature[];
  rows: Row[][];
}

function posesOf(samples: readonly MatchSample[], baselineMm: number, noise: DriftNoise): PoseRows[] {
  const poses = new Map<number, Map<number, Feature>>();
  for (const s of samples) {
    let features = poses.get(s.pose);
    if (!features) poses.set(s.pose, (features = new Map()));
    let feature = features.get(s.feature);
    if (!feature) features.set(s.feature, (feature = { id: s.feature, wide: s.wide, seen: {} }));
    feature.seen[s.eye] = s;
  }
  return [...poses].map(([pose, map]) => {
    const features = [...map.values()];
    return { pose, features, rows: features.map(f => rowsOf(f, baselineMm, noise)) };
  });
}

/** Information about the unknowns with both turns apart: `matrix · unknowns = vector`. */
interface Information {
  matrix: number[][];
  vector: number[];
}

function sumOf(parts: readonly { information: Information }[], sign = 1, from?: Information): Information {
  const matrix = from ? from.matrix.map(row => [...row]) : zeros(M, M), vector = from ? [...from.vector] : new Array<number>(M).fill(0);
  for (const { information } of parts)
    for (let i = 0; i < M; i++) {
      vector[i]! += sign * information.vector[i]!;
      for (let j = 0; j < M; j++) matrix[i]![j]! += sign * information.matrix[i]![j]!;
    }
  return { matrix, vector };
}

/** One pose's information with its own mirror error eliminated, and that error given a drift. */
function reducePose({ rows }: PoseRows, weights: readonly number[], pose: number) {
  const dd = zeros(M, M), dn = zeros(M, OWN), nn = zeros(OWN, OWN);
  const gd = new Array<number>(M).fill(0), gn = new Array<number>(OWN).fill(0);
  for (let i = 0; i < OWN; i++) nn[i]![i] = 1 / max(pose, 1e-9) ** 2;
  rows.forEach((group, f) => {
    const w = weights[f]!;
    if (w === 0) return;
    for (const { a, b, own } of group) {
      for (let i = 0; i < M; i++) {
        const ai = w * a[i]!;
        if (ai === 0) continue;
        gd[i]! += ai * b;
        for (let j = 0; j < M; j++) dd[i]![j]! += ai * a[j]!;
        for (let j = 0; j < OWN; j++) dn[i]![j]! += ai * own[j]!;
      }
      for (let i = 0; i < OWN; i++) {
        const oi = w * own[i]!;
        gn[i]! += oi * b;
        for (let j = 0; j < OWN; j++) nn[i]![j]! += oi * own[j]!;
      }
    }
  });
  const inv = inverse(nn);
  const gain = dn.map(row => inv.map((_, j) => row.reduce((sum, x, k) => sum + x * inv[k]![j]!, 0)));
  const information: Information = {
    matrix: dd.map((row, i) => row.map((x, j) => x - gain[i]!.reduce((sum, g, k) => sum + g * dn[j]![k]!, 0))),
    vector: gd.map((x, i) => gain[i]!.reduce((sum, g, k) => sum + g * gn[k]!, 0) - x),
  };
  /** The mirror's own error given a drift, rad: L x, L y, R x, R y. */
  const ownError = (drift: readonly number[]) => times(inv, gn.map((g, k) => -(g + dn.reduce((sum, row, i) => sum + row[k]! * drift[i]!, 0))));
  /** How far each feature is from the model, in sigma. */
  const misfits = (drift: readonly number[]): number[] => {
    const own = ownError(drift);
    return rows.map(group => group.reduce((worst, { a, b, own: o }) =>
      max(worst, abs(a.reduce((sum, x, i) => sum + x * drift[i]!, b) + o.reduce((sum, x, i) => sum + x * own[i]!, 0))), 0));
  };
  /** The square sum of that error in units of `pose`, and what it should be under this covariance of the unknowns. */
  const scatter = (drift: readonly number[], cov: number[][]) => {
    const left = inv.reduce((sum, row, k) => sum + row[k]! + gain.reduce((s, gi, i) => s + gi[k]! * gain.reduce((t, gj, j) => t + cov[i]![j]! * gj[k]!, 0), 0), 0);
    const unit = max(pose, 1e-9) ** 2;
    return { seen: ownError(drift).reduce((sum, x) => sum + x * x, 0) / unit, expected: OWN - left / unit };
  };
  return { information, misfits, ownError, scatter };
}
type ReducedPose = ReturnType<typeof reducePose>;

const withPrior = (matrix: number[][], prior: number) =>
  inverse(matrix.map((row, i) => row.map((x, j) => (i === j ? x + 1 / prior ** 2 : x))));

/** The rigid drift, in the equations' unknowns and in its own. */
function solveRigid({ matrix, vector }: Information, prior: number) {
  const fold = <T>(of: (i: number) => T, add: (a: T, b: T) => T): T[] =>
    Array.from({ length: N }, (_, n) => {
      const e = n < K ? 0 : 1, k = n % K, i = FREE * e + k;
      return k === IMAGE ? add(of(i), of(FREE * e + FIELD)) : of(i);
    });
  const add = (a: number, b: number) => a + b;
  const rows = fold(i => fold(j => matrix[i]![j]!, add), (a, b) => a.map((x, j) => x + b[j]!));
  const covariance = withPrior(rows, prior), drift = times(covariance, fold(i => vector[i]!, add));
  return { covariance, drift, unknowns: rigid(drift) };
}

const cross = (o: Point2d, a: Point2d, b: Point2d) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** The convex outline of `points`. */
function outline(points: readonly Point2d[]): Point2d[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const chain = (list: Point2d[]) => list.reduce<Point2d[]>((hull, p) => {
    while (hull.length > 1 && cross(hull.at(-2)!, hull.at(-1)!, p) <= 0) hull.pop();
    return [...hull, p];
  }, []).slice(0, -1);
  return [...chain(sorted), ...chain(sorted.reverse())];
}

/** Whether a place lies within the outline of `points`, up to a hundredth of its size. */
export function insideOutline(points: readonly Point2d[]): (at: Point2d) => boolean {
  const hull = outline(points), slack = hull.reduce((sum, p) => max(sum, abs(p.x), abs(p.y)), 0) / 100;
  return at => hull.length > 2 && hull.every((a, i) => {
    const b = hull[(i + 1) % hull.length]!;
    return cross(a, b, at) >= -slack * hypot(b.x - a.x, b.y - a.y);
  });
}

/** The part of a field of half spans `field` inside the outline of `points`. */
export function enclosed(points: readonly Point2d[], field: Point2d): number {
  const area = outline(points).reduce((sum, a, i, hull) => {
    const b = hull[(i + 1) % hull.length]!;
    return sum + (a.x * b.y - a.y * b.x) / 2;
  }, 0);
  return min(1, area / (4 * field.x * field.y));
}

interface PoseEstimate {
  reduced: ReducedPose;
  /** Raw angle of each eye with matches that count. */
  angles: Partial<Record<Eye, Point2d>>;
  features: number;
  inliers: number;
}

const poseEstimate = (pose: PoseRows, weights: readonly number[], noise: DriftNoise): PoseEstimate => {
  const angles: PoseEstimate["angles"] = {};
  pose.features.forEach(({ seen }, f) => {
    if (weights[f]) for (const eye of EYES) if (seen[eye]) angles[eye] = seen[eye].angle;
  });
  return { reduced: reducePose(pose, weights, noise.pose), angles, features: weights.length, inliers: weights.reduce((sum, w) => sum + w, 0) };
};

/** One drift from poses whose matches are chosen, with sigmas that own up to what the noise model leaves out. */
function estimateFrom(poses: readonly PoseEstimate[], { baselineMm, prior = PRIOR_RAD, rangeSigma = 0, field }: SolveOptions) {
  const parts = poses.filter(p => p.inliers).map(p => p.reduced), total = sumOf(parts);
  const { covariance: cov, drift, unknowns } = solveRigid(total, prior);

  // Poses that scatter more than `noise.pose` lets them widen every sigma alike.
  const free = [0, 1].flatMap(e => [0, 1, 2, 3, IMAGE].map(k => K * e + k)), wide = free.map(i => free.map(j => cov[i]![j]!));
  const scatter = parts.map(p => p.scatter(unknowns, wide));
  const expected = scatter.reduce((sum, s) => sum + s.expected, 0);
  const excess = expected >= 1 ? max(1, scatter.reduce((sum, s) => sum + s.seen, 0) / expected) : 1;
  const covariance = COMBINE.map(p => COMBINE.map(q =>
    excess * p.reduce((sum, x, i) => sum + x * q.reduce((s, y, j) => s + y * cov[i]![j]!, 0), 0)));
  const vergence = DRIFT_PARAMETERS.indexOf("vergence");
  covariance[vergence]![vergence]! += (baselineMm * rangeSigma) ** 2;

  // The jackknife over poses; for a turn also half of what the field and the images disagree by.
  const without = parts.length < 2 ? [] : parts.map(p => solveRigid(sumOf([p], -1, total), prior).drift);
  const jackknife = (of: (drift: number[]) => number) => {
    const values = without.map(of), mean = values.reduce((sum, v) => sum + v, 0) / values.length;
    return values.length ? sqrt((1 - 1 / values.length) * values.reduce((sum, v) => sum + (v - mean) ** 2, 0)) : 0;
  };
  const spread = COMBINE.map(row => jackknife(d => row.reduce((sum, x, i) => sum + x * d[i]!, 0)));
  if (without.length) {
    const apart = times(withPrior(total.matrix, prior), total.vector);
    for (const [e, name] of (["rollL", "rollR"] as const).entries()) {
      const i = DRIFT_PARAMETERS.indexOf(name);
      spread[i] = max(spread[i]!, abs(apart[FREE * e + FIELD]! - apart[FREE * e + IMAGE]!) / 2);
    }
  }

  const values = times(COMBINE, drift);
  const parameters = Object.fromEntries(DRIFT_PARAMETERS.map((name, i) => {
    const noise = sqrt(covariance[i]![i]!), limit = PINNED_SIGMA[name];
    const verdict: Verdict = noise > limit ? "weak" : spread[i]! > limit ? "inconsistent" : "pinned";
    return [name, { value: values[i]!, sigma: max(noise, spread[i]!), verdict }];
  })) as Record<DriftParameter, ParameterEstimate>;

  const magnification = Object.fromEntries(EYES.map((eye, e) => {
    // The solved error stretches the offsets, which the assumed magnification divided.
    const k = K * e + 3, value = 1 / (1 + drift[k]!);
    return [eye, { value, sigma: max(sqrt(excess * cov[k]![k]!), jackknife(d => d[k]!)) * value ** 2 }];
  })) as DriftEstimate["magnification"];

  const features = poses.reduce((sum, p) => sum + p.features, 0);
  const covers = (eye: Eye) => enclosed(poses.flatMap(({ angles }) => angles[eye] ?? []), field!);
  const estimate: DriftEstimate = {
    parameters, covariance, magnification, poses: poses.length, features, inlierRatio: poses.reduce((sum, p) => sum + p.inliers, 0) / features,
    coverage: field ? { L: covers("L"), R: covers("R") } : null,
  };
  return { estimate, unknowns };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// ---- the batch solve ------------------------------------------------------------------

/** The drift that explains `samples`; null without any. */
export function solveDrift(samples: readonly MatchSample[], options: SolveOptions): DriftSolution | null {
  const { baselineMm, noise = DRIFT_NOISE, prior = PRIOR_RAD } = options;
  if (!samples.length) return null;
  const poses = posesOf(samples, baselineMm, noise);
  const step = (weights: number[][]) => {
    const reduced = poses.map((p, i) => reducePose(p, weights[i]!, noise.pose));
    const { unknowns } = solveRigid(sumOf(reduced), prior);
    return { misfits: reduced.map(r => r.misfits(unknowns)) };
  };

  // Absolute residuals first, then a redescending weight whose scale shrinks
  // from the spread of wrong matches to the noise, then the inliers alone.
  const map = (m: number[][], f: (r: number) => number) => m.map(row => row.map(f));
  let { misfits } = step(poses.map(p => p.features.map(() => 1)));
  for (let i = 0; i < 15; i++) ({ misfits } = step(map(misfits, r => 1 / max(r, 1))));
  let scale = max(INLIER_SIGMA, 2 * median(misfits.flat()));
  for (let i = 0; i < 25; i++) {
    ({ misfits } = step(map(misfits, r => (1 / (1 + (r / scale) ** 2)) ** 2)));
    scale = max(INLIER_SIGMA, scale * 0.8);
  }
  const inliers = map(misfits, r => (r < INLIER_SIGMA ? 1 : 0));
  const kept = poses.map((p, i) => poseEstimate(p, inliers[i]!, noise));
  const { estimate, unknowns } = estimateFrom(kept, options);

  const residuals = poses.flatMap(({ features }, p) => features.flatMap((feature, f): Residual[] => {
    const { seen, wide } = feature;
    const at = (eye: Eye, d: readonly number[]) => {
      const { n, d: by } = ray(seen[eye]!), first = eye === "L" ? 0 : FREE;
      return by.map((g, axis) => g.reduce<number>((sum, x, k) => sum + x * d[first + k]!, n[axis]!));
    };
    const error = (eye: Eye, d: readonly number[]): Point2d => ({
      x: seen.L && seen.R ? (at("L", d)[0]! + at("R", d)[0]!) / 2 - wide.x : 0,
      y: at(eye, d)[1]! - wide.y,
    });
    const none = new Array<number>(M).fill(0);
    return EYES.filter(eye => seen[eye]).map(eye => ({
      pose: seen[eye]!.pose, feature: feature.id, eye, wide,
      before: error(eye, none), after: error(eye, unknowns), inlier: inliers[p]![f] === 1,
    }));
  }));
  const pointing = kept.flatMap(({ reduced, angles }, p) => {
    const own = reduced.ownError(unknowns), { pose } = poses[p]!;
    return EYES.flatMap((eye, e) => (angles[eye] ? [{ pose, eye, angle: angles[eye], error: { x: own[2 * e]!, y: own[2 * e + 1]! } }] : []));
  });
  return { ...estimate, residuals, pointing };
}

// ---- one pose at a time -------------------------------------------------------------------

/** Poses whose mirrors both stand within this angle are one pose, rad. */
export const MERGE_ANGLE_RAD = 4e-3;
const MAX_KEPT_POSES = 64;

export interface AccumulatorOptions extends SolveOptions {
  mergeAngle?: number;
}

/** The same solve fed one pose at a time in constant memory. A mirror's error
 *  repeats at a pose, so a second batch there replaces the first. */
export function createDriftAccumulator(options: AccumulatorOptions) {
  const { baselineMm, noise = DRIFT_NOISE, prior = PRIOR_RAD, mergeAngle = MERGE_ANGLE_RAD } = options;
  type Angles = Partial<Record<Eye, Point2d>>;
  let kept: { at: Angles; estimate: PoseEstimate }[] = [];

  const near = (a: Angles, b: Angles) =>
    EYES.every(eye => (a[eye] && b[eye] ? hypot(a[eye].x - b[eye].x, a[eye].y - b[eye].y) < mergeAngle : a[eye] === b[eye]));

  return {
    /** Adds what was matched at one pose; "new" is an independent look, "merged" replaced an earlier one. */
    add(samples: readonly MatchSample[]): "new" | "merged" | "empty" {
      if (!samples.length) return "empty";
      const at: Angles = {};
      for (const s of samples) at[s.eye] = s.angle;
      const [pose] = posesOf(samples.map(s => ({ ...s, pose: 0 })), baselineMm, noise);
      let weights = pose!.features.map(() => 1);
      // Against the pose's own best drift: a wrong match disagrees with its neighbours whatever the drift is.
      const misfits = () => {
        const { information, misfits } = reducePose(pose!, weights, noise.pose);
        return misfits(solveRigid(information, prior).unknowns);
      };
      for (let i = 0; i < 15; i++) weights = misfits().map(r => 1 / max(r, 1));
      for (let i = 0; i < 10; i++) weights = misfits().map(r => (1 / (1 + (r / INLIER_SIGMA) ** 2)) ** 2);
      weights = misfits().map(r => (r < INLIER_SIGMA ? 1 : 0));
      const others = kept.filter(k => !near(k.at, at));
      const merged = others.length < kept.length;
      kept = [...others, { at, estimate: poseEstimate(pose!, weights, noise) }].slice(-MAX_KEPT_POSES);
      return merged ? "merged" : "new";
    },
    estimate(): DriftEstimate | null {
      return kept.length ? estimateFrom(kept.map(k => k.estimate), options).estimate : null;
    },
    reset(): void {
      kept = [];
    },
  };
}

// ---- from an estimate to a stored drift -------------------------------------------------------

/** What an apply writes: the pinned parameters. */
export function appliedParameters({ parameters }: DriftEstimate): DriftParameter[] {
  return DRIFT_PARAMETERS.filter(name => parameters[name].verdict === "pinned");
}

/** The stored drift of both eyes in the solver's parameters. */
export function parametersOf({ L, R }: EyeDrifts): Record<DriftParameter, number> {
  const l = L ?? { x: 0, y: 0 }, r = R ?? { x: 0, y: 0 };
  return { gaze: (l.x + r.x) / 2, vergence: l.x - r.x, tiltL: l.y, tiltR: r.y, rollL: l.roll ?? 0, rollR: r.roll ?? 0 };
}

/** Both eyes' new drift; what is not pinned stays exactly what it is in `current`. */
export function driftFrom(estimate: DriftEstimate, current: EyeDrifts): EyeDrifts {
  const next = parametersOf(current), applied = appliedParameters(estimate);
  for (const name of applied) next[name] = estimate.parameters[name].value;
  const pan = applied.includes("gaze") || applied.includes("vergence");
  const of = (eye: Eye, tilt: "tiltL" | "tiltR", roll: "rollL" | "rollR"): PointingDrift | null => {
    const old = current[eye], turned = applied.includes(roll);
    if (!pan && !turned && !applied.includes(tilt)) return old;
    return {
      x: pan ? next.gaze + ((eye === "L" ? 1 : -1) * next.vergence) / 2 : old?.x ?? 0,
      y: next[tilt],
      ...((turned || old?.roll !== undefined) && { roll: next[roll] }),
    };
  };
  return { L: of("L", "tiltL", "rollL"), R: of("R", "tiltR", "rollR") };
}

/** The sigma a magnification needs to be stored, and the largest change of one apply. */
export const MAGNIFICATION_SIGMA = 2e-3;
export const MAX_MAGNIFICATION_CHANGE = 0.05;

/** Each eye's magnification as the scene shows it, given what the matches assumed; null keeps the stored one. */
export function magnificationFrom({ magnification }: Pick<DriftEstimate, "magnification">, assumed: Record<Eye, number>): Record<Eye, number | null> {
  const of = (eye: Eye) => {
    const { value, sigma } = magnification[eye];
    return sigma <= MAGNIFICATION_SIGMA && abs(value - 1) <= MAX_MAGNIFICATION_CHANGE ? assumed[eye] * value : null;
  };
  return { L: of("L"), R: of("R") };
}

/** The largest step from `current`, as a fraction of its limit. */
export function largestChange(estimate: DriftEstimate, current: EyeDrifts, limits = MAX_CHANGE) {
  const now = parametersOf(current);
  let worst = { name: "gaze" as DriftParameter, change: 0, ratio: 0 };
  for (const name of appliedParameters(estimate)) {
    const change = estimate.parameters[name].value - now[name], ratio = abs(change) / limits[name];
    if (ratio > worst.ratio) worst = { name, change, ratio };
  }
  return worst;
}

const mrad = (v: number) => `${(v * 1e3).toFixed(2)} mrad`;

/** Why nothing of `estimate` may replace `current`, or null. */
export function driftFault(estimate: DriftEstimate | null, current: EyeDrifts, limits = MAX_CHANGE): DriftFault | null {
  const lacks = (requirement: DriftRequirement, message: string): DriftFault => ({ code: "drift_unobservable", requirement, message });
  const { poses = 0, features = 0, coverage = null } = estimate ?? {};
  if (!estimate || poses < MIN_POSES) return lacks("poses", `Too few poses: ${poses} of the ${MIN_POSES} needed.`);
  if (features < MIN_FEATURES) return lacks("features", `Too few features: ${features} of the ${MIN_FEATURES} needed.`);
  const narrow = coverage && EYES.filter(eye => coverage[eye] < MIN_COVERAGE);
  if (narrow?.length)
    return lacks("coverage", `Too little of the field: ${narrow.map(eye => `${eye} ${Math.round(coverage![eye] * 100)} %`).join(", ")} of the ${MIN_COVERAGE * 100} % needed.`);
  if (estimate.inlierRatio < MIN_INLIER_RATIO)
    return { code: "matches_disagree", message: `Only ${Math.round(estimate.inlierRatio * 100)} % of the matches agree on one drift.` };
  if (!appliedParameters(estimate).length)
    return lacks("parameters", `Nothing is pinned: ${DRIFT_PARAMETERS.map(name => `${name} ± ${mrad(estimate.parameters[name].sigma)}`).join(", ")}.`);
  const { name, change, ratio } = largestChange(estimate, current, limits);
  if (ratio > 1) return { code: "drift_jump", message: `${name} would change by ${mrad(change)}; the limit is ${mrad(limits[name])}.` };
  return null;
}
