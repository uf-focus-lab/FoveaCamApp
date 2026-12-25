// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One solve for the wide lens, both eyes, the target and the platform. Ported
// from scripts/rig-solve.py, which it matches on test/fixtures/rig-solve.json.
// spec: docs/proposals/unified-calibration.md (2.6-2.8, 6)

import {
  add, at, CENTER, cross, dot, EYE_AT, EYES, panAxis, panFoot, parameterNames, POSE, projection, scale, sub, targetAt, TARGETS_AT, tiltAxis,
  tiltFoot, VISIT, type Eye, type PlatformTurn, type RigCapture,
} from "./rig-model.js";
import {
  backlashOf, CHANCE, DISAGREE, disagreements, leftover, mirrorErrors, quadraticForm, residualMaps, spread, type Measured, type ModelChecks, type ResidualMaps,
} from "./rig-checks.js";
import { leastSquares, median } from "./dense.js";
import { centralFrame, GAIN, handHeld, looseOf, placeTarget, poseSigmaOf, priorOf, Problem, stepOf, type State } from "./rig-problem.js";

const { abs, max, min, sqrt, hypot, PI } = Math;

/** Sigma; dots beyond it leave once. */
const DROP = 5;
/** One pose in this many is predicted, not fitted, unless its placement has no other. */
const HOLDOUT = 7;
/** An eye with fewer mirror visits in a placement spares none of them. */
const SPARES = 3;

/** What the runtime needs. Unknowns without a tolerance get no verdict. */
export const TOLERANCE: Record<string, number> = { "wide.f": 1.6, "wide.cx": 1, "wide.cy": 1, "wide.k1": 5e-3, "wide.k2": 0.1, "wide.p1": 5e-4, "wide.p2": 5e-4 };
for (const e of EYES)
  for (const [n, t] of Object.entries({ rx: 2e-4, ry: 2e-4, rz: 2e-4, x: 1, y: 1, z: 1, f: 14.4, incidence: 2e-3, fold: 2e-3, d: 1, Tx0: GAIN * 1e-3, Tx1: GAIN * 1e-3, Ty0: GAIN * 1e-3, Ty1: GAIN * 1e-3 }))
    TOLERANCE[`${e}.${n}`] = t;
/** Of the derived quantities; 1 mm where not listed. */
const DERIVED_TOLERANCE: Record<string, number> = { "axis.nonorthogonality": 2e-4 };
const IN_MM = new Set([...EYES.flatMap(e => ["x", "y", "z", "d", "ex", "ey", "s"].map(n => `${e}.${n}`)), ...[0, 1, 2, 3, 4, 5, 6].map(m => `warp${m}`), "pan.qx", "pan.qz", "tilt.qy", "tilt.qz"]);

export type RigVerdict = "pinned" | "weak" | "unobservable";
const RANK: readonly RigVerdict[] = ["pinned", "weak", "unobservable"];
const verdictOf = (sigma: number, tolerance: number): RigVerdict => (sigma <= tolerance ? "pinned" : sigma <= 10 * tolerance ? "weak" : "unobservable");

// ---- the result ------------------------------------------------------------------------------

export type RigFaultCode = "solve_diverged" | "no_platform" | "single_depth" | "markers_only" | "scale_assumed" | "platform_slip"
  | "halves_disagree" | "lens_shape" | "panel_shape" | "platform_backlash" | "mirror_drift" | "mirror_shape" | "solves_disagree";

/** No wide view of a placement: there is nothing to start from. */
export class NoDotsError extends Error {
  readonly code = "no_dots";
  constructor(placement: number) { super(`No wide view of placement ${placement}.`); }
}

export interface RigEstimate {
  names: string[];
  x: Float64Array;
  /** names.length squared, row by row; zero for what was frozen. */
  covariance: Float64Array;
  verdicts: Record<string, RigVerdict>;
  derived: Record<string, Measured>;
}

/** What the centre of a fovea frame looked at, in a pose the solve did not see. */
export interface RigSight {
  eye: Eye;
  placement: number;
  volts: readonly [number, number];
  /** Where the wide camera sees that point, px, and its depth in the rig frame, mm. */
  wide: readonly [number, number];
  z: number;
}

export interface RigSolution extends RigEstimate {
  /** Six numbers per fitted pose: pan, tilt, roll errors (rad) and play (mm). */
  poses: Map<number, Float64Array>;
  /** The mirror's own error at each visit, rad of tilt. */
  visits: Map<number, Float64Array>;
  faults: RigFaultCode[];
  /** Poses whose platform angle is off by half a full step or more. */
  slipped: number[];
  /** Per fitted frame, the dots that left. */
  dropped: number[][];
  /** `x`: the solve that did not see them. */
  holdout: { poses: number; visits: number; foveaMrad: number | null; widePx: number | null; sights: RigSight[]; x: Float64Array };
  /** What the model may lack. */
  checks: ModelChecks;
  maps: ResidualMaps;
  /** Of the used dots, normalized. */
  rms: number;
  iterations: number;
}

/** Quantities the operator knows by name. */
export function namedQuantities(x: Float64Array): Record<string, number> {
  const ep = panAxis(x).e, et = tiltAxis(x).e, qp = panFoot(x), qt = tiltFoot(x), v = (n: string) => x[at(n)]!;
  const n = cross(ep, et), size = hypot(...n), d = sub(qt, qp);
  // Nearest point of the two axes.
  const a = dot(cross(d, et), n) / size ** 2, b = dot(cross(d, ep), n) / size ** 2;
  const center = scale(add(add(qp, scale(ep, a)), add(qt, scale(et, b))), 0.5);
  const out: Record<string, number> = {
    baseline: hypot(...(["x", "y", "z"] as const).map(k => v(`R.${k}`) - v(`L.${k}`))),
    "axis.offset": dot(d, n) / size, "axis.nonorthogonality": PI / 2 - Math.acos(dot(ep, et)),
    "lever.x": -center[0], "lever.y": -center[1], "lever.z": -center[2],
  };
  for (let k = 0; targetAt(k) < x.length; k++) out[`target${k}.distance`] = hypot(...sub([x[targetAt(k) + 3]!, x[targetAt(k) + 4]!, x[targetAt(k) + 5]!], center));
  return out;
}

/** Each named quantity with the sigma the covariance gives it, and its derivative by the unknowns. */
export function deriveFrom(x: Float64Array, covariance: Float64Array) {
  const S = x.length, values = namedQuantities(x), names = Object.keys(values), gradients = Object.fromEntries(names.map(n => [n, new Float64Array(S)]));
  for (let i = 0; i < S; i++) {
    const variance = covariance[i * S + i]!;
    if (variance <= 0) continue;
    const h = 1e-3 * sqrt(variance), up = x.slice(), down = x.slice();
    up[i]! += h; down[i]! -= h;
    const a = namedQuantities(up), b = namedQuantities(down);
    for (const n of names) gradients[n]![i] = (a[n]! - b[n]!) / (2 * h);
  }
  const derived: Record<string, Measured> = Object.fromEntries(names.map(n => [n, { value: values[n]!, sigma: sqrt(max(quadraticForm(covariance, gradients[n]!), 0)) }]));
  return { derived, gradients };
}

/** How well the runtime needs a quantity: the bound of `pinned`. */
export const toleranceOf = (name: string) => TOLERANCE[name] ?? DERIVED_TOLERANCE[name] ?? 1;

/** What the runtime can rely on, by the sigmas alone; the target of a `loose` placement has none. */
export function judge(covariance: Float64Array, derived: Record<string, Measured>, platform: boolean, loose: ReadonlySet<number> = new Set()): Record<string, RigVerdict> {
  const S = sqrt(covariance.length), of = (n: string, sigma: number): [string, RigVerdict] => [n, verdictOf(sigma, toleranceOf(n))];
  return Object.fromEntries([...Object.keys(TOLERANCE).map(n => of(n, sqrt(covariance[at(n) * (S + 1)]!))),
    ...Object.entries(derived).filter(([n]) => (platform && !loose.has(Number(/^target(\d+)\./.exec(n)?.[1]))) || n === "baseline").map(([n, d]) => of(n, d.sigma))]);
}

/** Every length times what makes the pivots `baselineMm` apart. */
function rescaled(names: string[], x: Float64Array, covariance: Float64Array, baselineMm: number) {
  const S = x.length, r = EYE_AT.R + 3, l = EYE_AT.L + 3, v = [0, 1, 2].map(k => x[r + k]! - x[l + k]!), b = hypot(...v), s = baselineMm / b;
  const mm = names.map(n => IN_MM.has(n) || /^target\d+\.[xyz]$/.test(n));
  // J = diag(scale) − x ⊗ d(scale): applied to both sides of the covariance.
  const carry = (m: Float64Array) => {
    const out = m.slice();
    for (let j = 0; j < S; j++) {
      let turn = 0;
      for (let k = 0; k < 3; k++) turn += v[k]! * (m[(r + k) * S + j]! - m[(l + k) * S + j]!);
      for (let i = 0; i < S; i++) if (mm[i]) out[i * S + j] = s * m[i * S + j]! - (x[i]! * s / b ** 2) * turn;
    }
    return out;
  };
  const flip = (m: Float64Array) => m.map((_, k) => m[(k % S) * S + ((k / S) | 0)]!);
  /** A derivative by the rescaled unknowns, as one by the solved ones. */
  const back = (g: Float64Array) => {
    const out = g.map((w, i) => (mm[i] ? w * s : w)), pull = (g.reduce((sum, w, i) => sum + (mm[i] ? w * x[i]! : 0), 0) * s) / b ** 2;
    v.forEach((d, k) => { out[r + k]! -= pull * d; out[l + k]! += pull * d; });
    return out;
  };
  return { x: x.map((w, i) => (mm[i] ? w * s : w)), covariance: flip(carry(flip(carry(covariance)))), s, back };
}

// ---- the solve -----------------------------------------------------------------------------------

export interface RigSolveOptions {
  /** The record in force: what this capture leaves weak is held at its value and sigma. */
  previous?: RigEstimate;
  /** Predict one pose in seven instead of fitting it; default true. */
  holdOut?: boolean;
}
export type RigStage = "wide" | "eyes" | "together" | "refine" | "review";
export interface RigProgress {
  stage: RigStage;
  iteration: number;
  /** The shared unknowns as they stand. */
  x: Float64Array;
}

/** What each stage frees. The eyes start alone, against the poses the wide camera found. */
export function stagesOf(names: string[]) {
  const eye = (n: string) => n.startsWith("L.") || n.startsWith("R.");
  const first = new Set(["rx", "ry", "rz", "x", "y", "z", "f", "Tx0", "Tx1", "Ty0", "Ty1"]);
  const mask = (f: (n: string) => boolean) => Uint8Array.from(names, n => (f(n) ? 1 : 0));
  return [
    { stage: "wide", free: mask(n => !eye(n)), cameras: "C", movePoses: true },
    { stage: "eyes", free: mask(n => eye(n) && first.has(n.slice(2))), cameras: "LR", movePoses: false },
    { stage: "together", free: mask(() => true), cameras: "CLR", movePoses: true },
  ] as const;
}

/** The solve as steps: it yields after every iteration, so a caller can show it, breathe, or stop. */
export function* rigSolveSteps(capture: RigCapture, { previous, holdOut = true }: RigSolveOptions = {}): Generator<RigProgress, RigSolution> {
  const placements = 1 + max(...capture.frames.map(f => f.placement)), names = parameterNames(placements), { platform } = capture;
  const order = [...new Set(capture.frames.map(f => f.pose))].sort((a, b) => a - b);
  const placementOf = new Map(capture.frames.map(f => [f.pose, `${f.placement} ${!!f.byHand}`])), only = (pose: number) => !order.some(p => p !== pose && placementOf.get(p) === placementOf.get(pose));
  const held = new Set(holdOut && order.length >= HOLDOUT ? order.filter((p, i) => i % HOLDOUT === HOLDOUT >> 1 && !only(p)) : []);
  const heldVisits = holdOut ? sparedVisits(capture, held) : new Set<number>();
  const frames = capture.frames.filter(f => !held.has(f.pose) && !heldVisits.has(f.visit));
  const loose = looseOf(frames), prior = priorOf(placements, platform, loose);
  const problem = new Problem(capture.half, frames, prior, poseSigmaOf(capture));
  let state: State = { x: prior.mean.slice(), own: problem.zero() }, iterations = 0;
  function* report<T>(stage: RigStage, steps: Generator<void, T>): Generator<RigProgress, T> {
    for (let r = steps.next(); ; r = steps.next()) {
      if (r.done) return r.value;
      yield { stage, iteration: ++iterations, x: state.x };
    }
  }

  for (let k = 0; k < placements; k++) {
    const f = centralFrame(frames, k);
    if (!f) throw new NoDotsError(k);
    placeTarget(state.x, prior.mean, f);
  }
  frames.forEach((f, i) => { if (f.camera === "C" && (!platform || f.byHand)) state.own[problem.blockOf[i]!]!.set(handHeld(f, state.x)); });
  if (previous) state.x.set(previous.x.subarray(0, TARGETS_AT));
  for (const { stage, free, cameras, movePoses } of stagesOf(names)) state = yield* report(stage, problem.settle(state, free, cameras, movePoses));
  frames.forEach((_, i) => { problem.used[i] = Uint8Array.from(problem.residuals(state, i), r => (r <= DROP ? 1 : 0)); });
  const all = new Uint8Array(names.length).fill(1);
  let good: boolean;
  ({ state, good } = yield* report("refine", problem.finish(state, all)));
  let { covariance } = problem.covariance(state);
  const alone = judge(covariance, {}, platform);
  if (previous) {
    for (const [n, v] of Object.entries(alone)) {
      const i = at(n), sigma = sqrt(previous.covariance[i * (previous.x.length + 1)]!);
      if (v !== "pinned" && sigma > 0) { prior.mean[i] = previous.x[i]!; prior.sigma[i] = sigma; }
    }
    ({ state, good } = yield* report("refine", problem.finish(state, all)));
    ({ covariance } = problem.covariance(state));
  }
  yield { stage: "review", iteration: iterations, x: state.x };

  let sum = 0, count = 0;
  frames.forEach((_, i) => problem.residuals(state, i).forEach((r, n) => { if (problem.used[i]![n]) { sum += r * r; count++; } }));
  const holdout = predictHeld(capture, held, heldVisits, state.x, problem.poseSigma);
  const slipped = platform ? problem.blocks.filter((block, b) => !block.byHand && max(...claimedOf(frames[block.frames[0]!]!).map(k => abs(state.own[b]![k]!))) > stepOf(capture) / 2).map(b => b.pose) : [];
  const depths = Array.from({ length: placements }, (_, k) => hypot(...state.x.subarray(targetAt(k) + 3, targetAt(k) + 6)));
  const maps = residualMaps(problem, state), moves = disagreements(problem, state), raw = covariance;
  let { x, own } = state, back = (g: Float64Array) => g;
  const given = capture.scale === "baseline" || capture.scale === "assumed";
  if (given) {
    const r = rescaled(names, x, covariance, capture.baselineMm || 200);
    ({ x, covariance, back } = r);
    own = own.map(v => v.map((w, k) => (k >= 3 && k < POSE ? w * r.s : w)));
    holdout.sights = holdout.sights.map(sight => ({ ...sight, z: sight.z * r.s }));
  }
  holdout.x = x;
  const { derived, gradients } = deriveFrom(x, covariance), verdicts = { ...judge(covariance, derived, platform, loose), ...alone };

  // Halves that disagree: a quantity is known no better than they agree on it, and
  // no sigma is better than the worst disagreement makes it.
  const apart: ModelChecks["apart"] = {};
  const gradientOf = Object.fromEntries(Object.keys(verdicts).filter(n => n !== "baseline" || !given).map(n => [n, gradients[n] ? back(gradients[n]) : new Float64Array(x.length).fill(1, at(n), at(n) + 1)]));
  for (const [n, g] of Object.entries(gradientOf)) { const d = spread(moves, raw, g); if (d) apart[n] = d; }
  const stretch = max(0, ...Object.values(apart).map(d => d.sigmas)) / CHANCE;
  const atBest = (n: string, v: RigVerdict) => { if (RANK.indexOf(v) > RANK.indexOf(verdicts[n]!)) verdicts[n] = v; };
  if (stretch) for (const [n, g] of Object.entries(gradientOf)) atBest(n, verdictOf(max(apart[n]?.distance ?? 0, stretch * sqrt(quadraticForm(raw, g))), toleranceOf(n)));

  const checks: ModelChecks = { lensPx: leftover(maps.sensor), panelMm: leftover(maps.panel), mirror: mirrorErrors(problem, state), apart,
    backlash: platform ? backlashOf(problem, state, [...slipped, ...problem.blocks.filter(b => b.byHand).map(b => b.pose)]) : { value: 0, sigma: 0 } };
  const { lensPx, panelMm, backlash, mirror } = checks, shows = ({ value, sigma }: Measured, least: number) => abs(value) > max(least, DISAGREE * sigma);
  const faults = ([
    ["solve_diverged", !good], ["no_platform", !platform], ["single_depth", max(...depths) < 1.2 * min(...depths)],
    ["markers_only", capture.frames.every(f => f.radius === 0)], ["scale_assumed", capture.scale === "assumed"], ["platform_slip", slipped.length > 0],
    ["halves_disagree", stretch > 0], ["lens_shape", lensPx.rms > 0.01 && lensPx.chi2 > 2], ["panel_shape", panelMm.rms > 0.02 && panelMm.chi2 > 2],
    ["platform_backlash", shows(backlash, 0.3e-3)], ["mirror_drift", EYES.some(e => shows(mirror[e].drift, 2e-4))], ["mirror_shape", EYES.some(e => mirror[e].rms > 2)],
  ] as const).filter(([, on]) => on).map(([code]) => code);
  // A wrong family of curves has no right coefficients; a drifting gain passes for distance, so for everything.
  for (const [fault, part] of [["lens_shape", "wide."], ["mirror_shape", ".T"], ["mirror_drift", ""]] as const)
    if (faults.includes(fault)) for (const n of Object.keys(verdicts)) if (n.includes(part)) atBest(n, "weak");
  return {
    names, x, covariance, derived, faults, slipped, holdout, iterations, verdicts, checks, maps,
    poses: new Map(problem.blocks.map((b, i) => [b.pose, own[i]!.slice(0, POSE)])),
    visits: new Map(problem.blocks.flatMap((b, i) => b.visits.map((v, k) => [v, own[i]!.slice(POSE + VISIT * k, POSE + VISIT * (k + 1))] as const))),
    dropped: problem.used.map(u => [...u.keys()].filter(n => !u[n])), rms: sqrt(sum / count / 2),
  };
}

/** The angles a platform tells of a pose: pan, tilt, and roll when its command has one. */
const claimedOf = ({ command }: { command: PlatformTurn }) => [...command.keys()];

/** One mirror visit of each eye in every placement whose held poses show that eye nothing, each time another one. */
function sparedVisits(capture: RigCapture, heldPoses: Set<number>): Set<number> {
  const spared = new Set<number>();
  for (const eye of EYES) for (const placement of new Set(capture.frames.map(f => f.placement))) {
    const frames = capture.frames.filter(f => f.camera === eye && f.placement === placement);
    const visits = [...new Set(frames.map(f => f.visit))].sort((a, b) => a - b);
    if (visits.length >= SPARES && !frames.some(f => heldPoses.has(f.pose))) spared.add(visits[placement % visits.length]!);
  }
  return spared;
}

/** Held-out poses and visits: each pose placed by its wide dots alone, then the eyes predicted at
 *  the commanded volts. rms per axis, mrad (fovea, one offset per visit) and px (wide). */
function predictHeld(capture: RigCapture, held: Set<number>, visits: Set<number>, x: Float64Array, poseSigma: readonly number[]): RigSolution["holdout"] {
  const fovea: number[] = [], wide: number[] = [], sights: RigSight[] = [], frozen = { mean: x, sigma: new Float64Array(x.length) }, uv = new Float64Array(2);
  const poses = new Set([...held, ...capture.frames.filter(f => visits.has(f.visit)).map(f => f.pose)]);
  for (const pose of poses) {
    const ofPose = capture.frames.filter(f => f.pose === pose), seen = ofPose.filter(f => f.camera === "C"), frames = held.has(pose) ? ofPose : ofPose.filter(f => visits.has(f.visit));
    if (!seen.length) continue;
    const problem = new Problem(capture.half, seen, frozen, poseSigma);
    let state: State = { x, own: problem.zero() };
    if (!capture.platform || seen[0]!.byHand) state.own[0]!.set(handHeld(seen[0]!, x));
    ({ state } = run(problem.fit(state, { free: new Uint8Array(x.length), cameras: "C", tolerance: 1e-3 })));
    const wideView = projection(x, capture.half, seen[0]!, state.own[0]!);
    for (const f of frames) {
      if (f.camera !== "C") {
        wideView.point(...centreOf(f.dots), uv);
        sights.push({ eye: f.camera, placement: f.placement, volts: f.volts!, wide: [uv[0]!, uv[1]!], z: wideView.z });
      }
      const view = projection(x, capture.half, f, state.own[0]!), du: number[] = [], dv: number[] = [];
      for (let i = 0; i < f.dots.length; i += 4) {
        view.point(f.dots[i]!, f.dots[i + 1]!, uv);
        du.push(f.dots[i + 2]! - uv[0]!); dv.push(f.dots[i + 3]! - uv[1]!);
      }
      if (f.camera === "C") wide.push(median([...du, ...dv].map(abs)) / 0.6745);
      else for (const d of [du, dv]) fovea.push((median(d) / x[at(`${f.camera}.f`)]!) * 1e3);
    }
  }
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  return { poses: held.size, visits: visits.size, foveaMrad: fovea.length ? sqrt(mean(fovea.map(v => v * v))) : null, widePx: wide.length ? mean(wide) : null, sights, x };
}

/** The point of the target at the centre of a frame, mm, from its dots alone. */
function centreOf(dots: Float64Array): [number, number] {
  const at = [...Array(dots.length / 4).keys()].map(i => 4 * i);
  const [x, y] = leastSquares(at.map(i => [dots[i + 2]! - CENTER[0], dots[i + 3]! - CENTER[1], 1]), at.map(i => [dots[i]!, dots[i + 1]!]))[2]!;
  return [x!, y!];
}

export function run<T>(steps: Generator<unknown, T>): T {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** The whole solve at once. Throws `NoDotsError`. */
export const solveRigSync = (capture: RigCapture, options?: RigSolveOptions): RigSolution => run(rigSolveSteps(capture, options));

/** Whether two solves found different rigs: a quantity apart by more than its
 *  tolerance and by more than the solve of fewer pictures leaves open. */
export function solvesDisagree(whole: RigEstimate, fewer: RigEstimate): boolean {
  const { x, covariance } = fewer;
  return Object.keys(TOLERANCE).some(n => abs(whole.x[at(n)]! - x[at(n)]!) > max(toleranceOf(n), DISAGREE * sqrt(covariance[at(n) * (x.length + 1)]!)));
}

/** The result to use: solved on every picture, and judged by a second solve that
 *  did not see the held-out ones. That one speaks for it unless they disagree. */
export function solveAndJudge(capture: RigCapture): RigSolution {
  const judging = solveRigSync(capture), solution = solveRigSync(capture, { holdOut: false });
  return { ...solution, holdout: judging.holdout, faults: solvesDisagree(solution, judging) ? [...solution.faults, "solves_disagree"] : solution.faults };
}

/** The whole solve, giving the event loop a turn after every iteration. Rejects
 *  with the signal's reason once aborted. */
export async function solveRig(capture: RigCapture, options: RigSolveOptions & { signal?: AbortSignal; onProgress?: (p: RigProgress) => void } = {}): Promise<RigSolution> {
  const steps = rigSolveSteps(capture, options);
  for (;;) {
    options.signal?.throwIfAborted();
    const r = steps.next();
    if (r.done) return r.value;
    options.onProgress?.(r.value);
    await new Promise(resolve => setTimeout(resolve));
  }
}
