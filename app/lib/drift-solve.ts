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
/** `inconsistent`: estimates from different poses differ by more than their sigma. The solver does not report it yet. */
export type Verdict = "pinned" | "weak" | "inconsistent";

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
/** A feature further than this many sigma from the model does not count. */
const INLIER_SIGMA = 4;

export type ParameterEstimate = {
  /** rad */
  value: number;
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
  /** In the order of `DRIFT_PARAMETERS`. */
  covariance: number[][];
  /** True over assumed fovea-to-wide magnification, per eye. */
  magnification: Record<Eye, { value: number; sigma: number }>;
  poses: number;
  features: number;
  inlierRatio: number;
}

export interface DriftSolution extends DriftEstimate {
  residuals: Residual[];
}

export type DriftFaultCode = "drift_unobservable" | "drift_jump" | "matches_disagree";
export type DriftFault = {
  code: DriftFaultCode;
  message: string;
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
    d: [[1 + tx * tx, 0, -ty - offset.y, offset.x], [0, 1 + ty * ty, tx + offset.x, offset.y]] as const,
  };
}

/** Equations `b + a·drift + own·error = 0` of one feature, whitened. */
function rowsOf({ wide, seen }: Feature, baselineMm: number, noise: DriftNoise): Row[] {
  const rows: Row[] = [];
  const add = (axis: 0 | 1, b: number, parts: Partial<Record<Eye, number>>, sigma: number, rays: Partial<Record<Eye, ReturnType<typeof ray>>>) => {
    const s = 1 / sigma, a = new Array<number>(N).fill(0), own = new Array<number>(OWN).fill(0);
    for (const [e, eye] of EYES.entries()) {
      const part = parts[eye];
      if (part === undefined) continue;
      const d = rays[eye]!.d[axis];
      for (let k = 0; k < K; k++) a[K * e + k] = part * d[k]! * s;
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
  return [...poses.values()].map(map => {
    const features = [...map.values()];
    return { features, rows: features.map(f => rowsOf(f, baselineMm, noise)) };
  });
}

/** Information about the drift: `matrix · drift = vector`. */
interface Information {
  matrix: number[][];
  vector: number[];
}

const noInformation = (): Information => ({ matrix: zeros(N, N), vector: new Array<number>(N).fill(0) });

function addTo(into: Information, { matrix, vector }: Information): void {
  for (let i = 0; i < N; i++) {
    into.vector[i]! += vector[i]!;
    for (let j = 0; j < N; j++) into.matrix[i]![j]! += matrix[i]![j]!;
  }
}

/** One pose's information with its own mirror error eliminated, and that error given a drift. */
function reducePose({ rows }: PoseRows, weights: readonly number[], pose: number) {
  const dd = zeros(N, N), dn = zeros(N, OWN), nn = zeros(OWN, OWN);
  const gd = new Array<number>(N).fill(0), gn = new Array<number>(OWN).fill(0);
  for (let i = 0; i < OWN; i++) nn[i]![i] = 1 / max(pose, 1e-9) ** 2;
  rows.forEach((group, f) => {
    const w = weights[f]!;
    if (w === 0) return;
    for (const { a, b, own } of group) {
      for (let i = 0; i < N; i++) {
        const ai = w * a[i]!;
        if (ai === 0) continue;
        gd[i]! += ai * b;
        for (let j = 0; j < N; j++) dd[i]![j]! += ai * a[j]!;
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
  /** How far each feature is from the model, in sigma. */
  const misfits = (drift: readonly number[]): number[] => {
    const own = times(inv, gn.map((g, k) => -(g + dn.reduce((sum, row, i) => sum + row[k]! * drift[i]!, 0))));
    return rows.map(group => group.reduce((worst, { a, b, own: o }) =>
      max(worst, abs(a.reduce((sum, x, i) => sum + x * drift[i]!, b) + o.reduce((sum, x, i) => sum + x * own[i]!, 0))), 0));
  };
  return { information, misfits };
}

function withPrior({ matrix, vector }: Information, prior: number) {
  const covariance = inverse(matrix.map((row, i) => row.map((x, j) => (i === j ? x + 1 / prior ** 2 : x))));
  return { covariance, drift: times(covariance, vector) };
}

function describe(drift: number[], cov: number[][], counts: Pick<DriftEstimate, "poses" | "features" | "inlierRatio">,
                  vergenceSigma = 0): DriftEstimate {
  const covariance = COMBINE.map(p => COMBINE.map(q =>
    p.reduce((sum, x, i) => sum + x * q.reduce((s, y, j) => s + y * cov[i]![j]!, 0), 0)));
  const vergence = DRIFT_PARAMETERS.indexOf("vergence");
  covariance[vergence]![vergence]! += vergenceSigma ** 2;
  const values = times(COMBINE, drift);
  const parameters = Object.fromEntries(DRIFT_PARAMETERS.map((name, i) => {
    const sigma = sqrt(covariance[i]![i]!);
    return [name, { value: values[i]!, sigma, verdict: sigma <= PINNED_SIGMA[name] ? "pinned" : "weak" }];
  })) as Record<DriftParameter, ParameterEstimate>;
  const magnification = Object.fromEntries(EYES.map((eye, e) => {
    // The solved error stretches the offsets, which the assumed magnification divided.
    const k = K * e + 3, value = 1 / (1 + drift[k]!);
    return [eye, { value, sigma: sqrt(cov[k]![k]!) * value ** 2 }];
  })) as DriftEstimate["magnification"];
  return { parameters, covariance, magnification, ...counts };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const count = (weights: number[][]) => weights.reduce((sum, w) => sum + w.length, 0);

// ---- the batch solve ------------------------------------------------------------------

/** The drift that explains `samples`; null without any. */
export function solveDrift(samples: readonly MatchSample[], options: SolveOptions): DriftSolution | null {
  const { baselineMm, noise = DRIFT_NOISE, prior = PRIOR_RAD, rangeSigma = 0 } = options;
  if (!samples.length) return null;
  const poses = posesOf(samples, baselineMm, noise);
  const step = (weights: number[][]) => {
    const total = noInformation();
    const reduced = poses.map((p, i) => reducePose(p, weights[i]!, noise.pose));
    for (const r of reduced) addTo(total, r.information);
    const { covariance, drift } = withPrior(total, prior);
    return { covariance, drift, misfits: reduced.map(r => r.misfits(drift)) };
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
  const { covariance, drift } = step(inliers);

  const residuals = poses.flatMap(({ features }, p) => features.flatMap((feature, f): Residual[] => {
    const { seen, wide } = feature;
    const at = (eye: Eye, d: readonly number[]) => {
      const { n, d: by } = ray(seen[eye]!), first = eye === "L" ? 0 : K;
      return by.map((g, axis) => g.reduce<number>((sum, x, k) => sum + x * d[first + k]!, n[axis]!));
    };
    const error = (eye: Eye, d: readonly number[]): Point2d => ({
      x: seen.L && seen.R ? (at("L", d)[0]! + at("R", d)[0]!) / 2 - wide.x : 0,
      y: at(eye, d)[1]! - wide.y,
    });
    const none = new Array<number>(N).fill(0);
    return EYES.filter(eye => seen[eye]).map(eye => ({
      pose: seen[eye]!.pose, feature: feature.id, eye, wide,
      before: error(eye, none), after: error(eye, drift), inlier: inliers[p]![f] === 1,
    }));
  }));
  const features = count(inliers);
  return {
    ...describe(drift, covariance, {
      poses: poses.length, features, inlierRatio: inliers.flat().reduce((sum, w) => sum + w, 0) / features,
    }, baselineMm * rangeSigma),
    residuals,
  };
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
  type Kept = { angles: Partial<Record<Eye, Point2d>>; information: Information; features: number; inliers: number };
  let kept: Kept[] = [];

  const near = (a: Kept["angles"], b: Kept["angles"]) =>
    EYES.every(eye => (a[eye] && b[eye] ? hypot(a[eye].x - b[eye].x, a[eye].y - b[eye].y) < mergeAngle : a[eye] === b[eye]));

  return {
    /** Adds what was matched at one pose; "new" is an independent look, "merged" replaced an earlier one. */
    add(samples: readonly MatchSample[]): "new" | "merged" | "empty" {
      if (!samples.length) return "empty";
      const angles: Kept["angles"] = {};
      for (const s of samples) angles[s.eye] = s.angle;
      const [pose] = posesOf(samples.map(s => ({ ...s, pose: 0 })), baselineMm, noise);
      let weights = pose!.features.map(() => 1);
      // Against the pose's own best drift: a wrong match disagrees with its neighbours whatever the drift is.
      const misfits = () => {
        const { information, misfits } = reducePose(pose!, weights, noise.pose);
        return misfits(withPrior(information, prior).drift);
      };
      for (let i = 0; i < 15; i++) weights = misfits().map(r => 1 / max(r, 1));
      for (let i = 0; i < 10; i++) weights = misfits().map(r => (1 / (1 + (r / INLIER_SIGMA) ** 2)) ** 2);
      weights = misfits().map(r => (r < INLIER_SIGMA ? 1 : 0));
      const entry: Kept = {
        angles, information: reducePose(pose!, weights, noise.pose).information,
        features: weights.length, inliers: weights.reduce((sum, w) => sum + w, 0),
      };
      const others = kept.filter(k => !near(k.angles, angles));
      const merged = others.length < kept.length;
      kept = [...others, entry].slice(-MAX_KEPT_POSES);
      return merged ? "merged" : "new";
    },
    estimate(): DriftEstimate | null {
      if (!kept.length) return null;
      const total = noInformation();
      for (const k of kept) addTo(total, k.information);
      const { covariance, drift } = withPrior(total, prior);
      const features = kept.reduce((sum, k) => sum + k.features, 0);
      return describe(drift, covariance, {
        poses: kept.length, features, inlierRatio: kept.reduce((sum, k) => sum + k.inliers, 0) / features,
      });
    },
    reset(): void {
      kept = [];
    },
  };
}

// ---- from an estimate to a stored drift -------------------------------------------------------

/** What an apply writes: everything but the vergence offset, which joins only once it is pinned. */
export function appliedParameters({ parameters }: DriftEstimate): DriftParameter[] {
  return DRIFT_PARAMETERS.filter(name => name !== "vergence" || parameters.vergence.verdict === "pinned");
}

/** The stored drift of both eyes in the solver's parameters. */
export function parametersOf({ L, R }: EyeDrifts): Record<DriftParameter, number> {
  const l = L ?? { x: 0, y: 0 }, r = R ?? { x: 0, y: 0 };
  return { gaze: (l.x + r.x) / 2, vergence: l.x - r.x, tiltL: l.y, tiltR: r.y, rollL: l.roll ?? 0, rollR: r.roll ?? 0 };
}

/** Both eyes' new drift; a weak vergence offset stays what it is in `current`. */
export function driftFrom(estimate: DriftEstimate, current: EyeDrifts): Record<Eye, PointingDrift> {
  const next = parametersOf(current);
  for (const name of appliedParameters(estimate)) next[name] = estimate.parameters[name].value;
  return {
    L: { x: next.gaze + next.vergence / 2, y: next.tiltL, roll: next.rollL },
    R: { x: next.gaze - next.vergence / 2, y: next.tiltR, roll: next.rollR },
  };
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

/** Why `estimate` may not replace `current`, or null. */
export function driftFault(estimate: DriftEstimate | null, current: EyeDrifts, limits = MAX_CHANGE): DriftFault | null {
  if (!estimate || estimate.poses < MIN_POSES || estimate.features < MIN_FEATURES)
    return {
      code: "drift_unobservable",
      message: `${estimate?.features ?? 0} features at ${estimate?.poses ?? 0} poses; at least ${MIN_FEATURES} at ${MIN_POSES} are needed.`,
    };
  if (estimate.inlierRatio < MIN_INLIER_RATIO)
    return { code: "matches_disagree", message: `Only ${Math.round(estimate.inlierRatio * 100)} % of the matches agree on one drift.` };
  const weak = appliedParameters(estimate).filter(name => estimate.parameters[name].verdict === "weak");
  if (weak.length)
    return {
      code: "drift_unobservable",
      message: `Not pinned: ${weak.map(name => `${name} ± ${mrad(estimate.parameters[name].sigma)}`).join(", ")}.`,
    };
  const { name, change, ratio } = largestChange(estimate, current, limits);
  if (ratio > 1) return { code: "drift_jump", message: `${name} would change by ${mrad(change)}; the limit is ${mrad(limits[name])}.` };
  return null;
}
