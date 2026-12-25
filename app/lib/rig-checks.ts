// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Is the model the rig's? What a finished solve leaves behind, and whether its
// halves agree: a flaw the model lacks must not pass for a confident answer.
// spec: docs/proposals/unified-calibration.md (6.4)

import { median } from "./dense.js";
import { EYE_AT, T_AT, voltTerms, type Eye } from "./rig-model.js";
import { sigmaOf, VISIT_SIGMA, type Problem, type State } from "./rig-problem.js";

const { abs, max, min, sqrt } = Math;

/** Sigma between two halves of a capture that chance does not explain. */
export const DISAGREE = 5;
/** What the largest of all comparisons reaches without a flaw. */
export const CHANCE = 3;
type Half = "near" | "early" | "left" | "up";
type Cells = Map<number, number[]>;
export interface Measured {
  value: number;
  sigma: number;
}

/** What stays in the same place, by cell: information, then information times the mean residual. */
export interface ResidualMaps {
  /** px, 90 px cells of the wide sensor, by column + 16 row. */
  sensor: Cells;
  /** mm of panel height, 32 x 18 cells, by column + 32 row. */
  panel: Cells;
}

export interface ModelChecks {
  /** rms beyond noise, and mean chi square, of what the lens and the panel shapes leave. */
  lensPx: { rms: number; chi2: number };
  panelMm: { rms: number; chi2: number };
  /** The platform's error arriving from below minus from above, rad, of the worse axis. */
  backlash: Measured;
  /** Relative gain change over the capture, and the rms of the visits' errors in their prior sigma. */
  mirror: Record<Eye, { drift: Measured; rms: number }>;
  /** What two halves of the capture disagree about: how far, in sigma, and which halves. */
  apart: Record<string, { distance: number; sigmas: number; half: Half }>;
}

/** The poses of one half, by name. What the model leaves out pulls the halves apart. */
function halvesOf(problem: Problem): [Half, Set<number>][] {
  const poses = problem.blocks.map(b => ({ pose: b.pose, frame: problem.frames[b.frames[0]!]! }));
  const middle = new Map<number, number>();
  for (const { frame: { placement } } of poses)
    if (!middle.has(placement)) middle.set(placement, median(poses.filter(p => p.frame.placement === placement).map(p => p.pose)));
  const half = (name: Half, f: (p: (typeof poses)[number]) => boolean): [Half, Set<number>] => [name, new Set(poses.filter(f).map(p => p.pose))];
  return [half("near", p => p.frame.placement === 0), half("early", p => p.pose <= middle.get(p.frame.placement)!),
    half("left", p => p.frame.command[0] < 0), half("up", p => p.frame.command[1] < 0)]
    .filter(([, h]) => min(h.size, poses.length - h.size) >= 4);
}

export const quadraticForm = (m: Float64Array, g: Float64Array): number => {
  let sum = 0;
  const S = g.length;
  for (let i = 0; i < S; i++) if (g[i]) for (let j = 0; j < S; j++) if (g[j]) sum += g[i]! * m[i * S + j]! * g[j]!;
  return sum;
};

/** Per half and its complement: how far the unknowns move when only it is fitted
 *  (one linear step), and the covariance it gives. */
export function disagreements(problem: Problem, state: State) {
  return halvesOf(problem).flatMap(([half, poses]) => [poses, new Set(problem.blocks.map(b => b.pose).filter(p => !poses.has(p)))]
    .map(side => ({ half, ...problem.covariance(state, side) })));
}

/** The largest move of one quantity that chance does not explain. */
export function spread(moves: ReturnType<typeof disagreements>, covariance: Float64Array, gradient: Float64Array): ModelChecks["apart"][string] | null {
  let worst: ModelChecks["apart"][string] | null = null;
  const variance = quadraticForm(covariance, gradient);
  for (const { half, step, covariance: own } of moves) {
    const distance = abs(step.reduce((sum, v, i) => sum + v * gradient[i]!, 0));
    const sigmas = distance / sqrt(max(quadraticForm(own, gradient) - variance, 1e-2 * variance));
    if (sigmas > DISAGREE && distance > (worst?.distance ?? 0)) worst = { distance, sigmas, half };
  }
  return worst;
}

export function leftover(cells: Cells, least = 20): { rms: number; chi2: number } {
  if (cells.size < least) return { rms: 0, chi2: 1 };
  let beyond = 0, chi2 = 0;
  for (const [a, ...b] of cells.values()) {
    const square = b.reduce((sum, v) => sum + (v / a!) ** 2, 0) / b.length;
    beyond += square - 1 / a!; chi2 += square * a!;
  }
  return { rms: sqrt(max(beyond / cells.size, 0)), chi2: chi2 / cells.size };
}

export function residualMaps(problem: Problem, state: State): ResidualMaps {
  const sensor: Cells = new Map(), panel: Cells = new Map(), uv = new Float64Array(2), up = new Float64Array(2), [hx, hy] = problem.half;
  const put = (cells: Cells, key: number, ...values: number[]) => {
    const c = cells.get(key);
    if (c) values.forEach((v, i) => { c[i]! += v; }); else cells.set(key, values);
  };
  problem.frames.forEach((f, i) => {
    const view = problem.view(state, i), w = 1 / sigmaOf(f) ** 2;
    problem.used[i]!.forEach((used, n) => {
      if (!used) return;
      const [x, y, u, v] = f.dots.subarray(4 * n, 4 * n + 4) as unknown as [number, number, number, number];
      view.point(x, y, up, 1); view.point(x, y, uv);
      const a = up[0]! - uv[0]!, b = up[1]! - uv[1]!, du = u - uv[0]!, dv = v - uv[1]!;
      put(panel, Math.floor((x / hx) * 16) + 32 * Math.floor((y / hy) * 9), w * (a * a + b * b), w * (a * du + b * dv));
      if (f.camera === "C") put(sensor, Math.floor(u / 90) + 16 * Math.floor(v / 90), w, w * du, w * dv);
    });
  });
  const known = (cells: Cells, sigma: number) => new Map([...cells].filter(([, [a]]) => a! > 1 / sigma ** 2));
  return { sensor: known(sensor, 0.02), panel: known(panel, 0.05) };
}

export function backlashOf(problem: Problem, state: State, slipped: readonly number[]): Measured {
  let worst: Measured = { value: 0, sigma: 0 };
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const variance = (v: number[]) => mean(v.map(x => (x - mean(v)) ** 2)) / (v.length - 1);
  for (const axis of [0, 1] as const) {
    const below: number[] = [], above: number[] = [], command = (b: number) => problem.frames[problem.blocks[b]!.frames[0]!]!.command[axis];
    for (let b = 1; b < problem.blocks.length; b++) {
      const step = command(b) - command(b - 1);
      if (abs(step) > 1e-3 && !slipped.includes(problem.blocks[b]!.pose)) (step > 0 ? below : above).push(state.own[b]![axis]!);
    }
    if (min(below.length, above.length) < 4) continue;
    const value = mean(below) - mean(above);
    if (abs(value) > abs(worst.value)) worst = { value, sigma: sqrt(variance(below) + variance(above)) };
  }
  return worst;
}

export function mirrorErrors(problem: Problem, { x, own }: State): ModelChecks["mirror"] {
  const first = problem.blocks[0]!.pose, last = problem.blocks.at(-1)!.pose;
  const one = (e: Eye) => {
    let a = 0, b = 0, s = 0, n = 0;
    problem.frames.forEach((f, i) => {
      if (f.camera !== e) return;
      const terms = voltTerms(f.volts!), when = (f.pose - (first + last) / 2) / max(last - first, 1);
      for (const axis of [0, 1]) {
        const error = own[problem.blockOf[i]!]![problem.visitAt[i]! + axis]! / VISIT_SIGMA[axis]!;
        const tilt = (terms.reduce((sum, t, k) => sum + t * x[EYE_AT[e] + T_AT + 9 * axis + k]!, 0) * when) / VISIT_SIGMA[axis]!;
        a += tilt * tilt; b += tilt * error; s += error * error; n++;
      }
    });
    return { drift: a > 0 ? { value: b / a, sigma: 1 / sqrt(a) } : { value: 0, sigma: 0 }, rms: n ? sqrt(s / n) : 0 };
  };
  return { L: one("L"), R: one("R") };
}
