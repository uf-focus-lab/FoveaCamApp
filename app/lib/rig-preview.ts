// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The rig solve while its capture is still running: one platform pose at a time,
// a step or two from where it stood, so the operator sees what is pinned already.
// spec: docs/proposals/unified-calibration.md (6.3)

import { parameterNames, V_UNIT, type Eye, type RigCapture, type RigFrame } from "./rig-model.js";
import { handHeld, looseOf, placeTarget, poseSigmaOf, priorOf, Problem, type State } from "./rig-problem.js";
import { deriveFrom, judge, run, stagesOf, type RigEstimate } from "./rig-solve.js";

/** Median residual, in sigma, above which a step or two will not do. */
const LOST = 2;
const STEPS = 2;
/** Cells of the coverage maps: 90 px of the wide sensor, an eighth of the mirror's travel. */
export const SENSOR_CELLS = [16, 12] as const, TRAVEL_CELLS = 8;

export interface RigCoverage {
  poses: number;
  /** Dots per cell of the wide sensor, row by row. */
  sensor: Uint32Array;
  /** Visits per cell of each eye's ±155 V, x across, row by row. */
  travel: Record<Eye, Uint32Array>;
}
export interface RigPreviewEstimate extends RigEstimate {
  coverage: RigCoverage;
  /** Of all dots, in sigma; about 1.2 when the model fits. */
  medianResidual: number;
}

/** `add` takes every frame of one pose, in the order of capture. Null when the
 *  pose has no wide view to place it by; it is then left out. */
export function createRigPreview({ half, platform, fullStep }: Pick<RigCapture, "half" | "platform" | "fullStep">) {
  const frames: RigFrame[] = [], own = new Map<number, Float64Array>(), poseSigma = poseSigmaOf({ platform, fullStep });
  const sensor = new Uint32Array(SENSOR_CELLS[0] * SENSOR_CELLS[1]), travel = { L: new Uint32Array(TRAVEL_CELLS ** 2), R: new Uint32Array(TRAVEL_CELLS ** 2) };
  let placements = 0, prior = priorOf(0, platform), x: Float64Array = prior.mean.slice();

  const place = (f: RigFrame) => {
    const wider = priorOf(f.placement + 1, platform, f.byHand ? [f.placement] : []), next = wider.mean.slice();
    next.set(x); wider.mean.set(prior.mean); wider.sigma.set(prior.sigma);
    placeTarget(next, wider.mean, f);
    prior = wider; x = next; placements = f.placement + 1;
  };
  const cover = (f: RigFrame) => {
    if (f.volts) {
      const cell = (v: number) => Math.min(TRAVEL_CELLS - 1, Math.max(0, Math.floor(((v / V_UNIT + 1) / 2) * TRAVEL_CELLS)));
      travel[f.camera as Eye][cell(f.volts[1]) * TRAVEL_CELLS + cell(f.volts[0])]!++;
    } else for (let i = 0; i < f.dots.length; i += 4) sensor[Math.floor(f.dots[i + 3]! / 90) * SENSOR_CELLS[0] + Math.floor(f.dots[i + 2]! / 90)]!++;
  };

  return {
    add(pose: readonly RigFrame[]): RigPreviewEstimate | null {
      const wide = pose.filter(f => f.camera === "C" && f.dots.length >= 16);
      if (!wide.length) return null;
      for (const f of wide) if (f.placement >= placements) place(f);

      // The new pose alone, by its wide view, then everything from there.
      const alone = new Problem(half, wide, prior, poseSigma), frozen = new Uint8Array(x.length);
      let state: State = { x, own: alone.zero() };
      if (!platform || wide[0]!.byHand) state.own[0]!.set(handHeld(wide[0]!, x));
      ({ state } = run(alone.fit(state, { free: frozen, huber: Infinity, cameras: "C", tolerance: 1e-2, limit: 5 })));
      const here = state.own[0]!;
      frames.push(...pose);
      const problem = new Problem(half, frames, prior, poseSigma), names = parameterNames(placements), all = new Uint8Array(names.length).fill(1);
      state = { x, own: problem.zero().map((zero, b) => { zero.set(own.get(problem.blocks[b]!.pose) ?? here); return zero; }) };
      const residual = () => problem.medianResidual(state, "CLR");
      if (own.size === 0 || residual() > LOST) for (const { free, cameras, movePoses } of stagesOf(names)) state = run(problem.settle(state, free, cameras, movePoses));
      else ({ state } = run(problem.fit(state, { free: all, tolerance: 0.1, limit: STEPS })));

      ({ x } = state);
      problem.blocks.forEach((b, i) => own.set(b.pose, state.own[i]!));
      pose.forEach(cover);
      const { covariance } = problem.covariance(state), { derived } = deriveFrom(x, covariance);
      return { names, x, covariance, derived, verdicts: judge(covariance, derived, platform, looseOf(frames)), medianResidual: residual(),
        coverage: { poses: own.size, sensor: sensor.slice(), travel: { L: travel.L.slice(), R: travel.R.slice() } } };
    },
  };
}
