// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Every state of the self-calibration strip, for the preview page and the
// strip's tests. The numbers are made up; no rig produced them.

import { DRIFT_PARAMETERS, MAGNIFICATION_SIGMA, MAX_MAGNIFICATION_CHANGE, type DriftParameter, type Verdict } from "@lib/drift-solve";
import type { EyeDrifts } from "@lib/pointing-drift";
import { plannedGrid } from "@modules/calibrate-extrinsic/sequence-view";
import { NO_SELF_CALIBRATION, type ResidualArrow, type SelfCalibration } from "../contract";
import { boxOf } from "../self-calibrate-plan";

const RANGE = { x: 0.13, y: 0.11 };
export const SAVED: EyeDrifts = { L: { x: 1.1e-3, y: -0.6e-3, roll: 2e-3 }, R: { x: 0.4e-3, y: 0.9e-3 } };

const estimate = (values: number[], sigmas: number[], weak: DriftParameter[] = ["vergence"], inconsistent: DriftParameter[] = []): SelfCalibration["estimate"] =>
  Object.fromEntries(DRIFT_PARAMETERS.map((name, i) =>
    [name, { value: values[i]! * 1e-3, sigma: sigmas[i]! * 1e-3, verdict: (weak.includes(name) ? "weak" : inconsistent.includes(name) ? "inconsistent" : "pinned") as Verdict }])) as SelfCalibration["estimate"];

/** Both eyes' magnification, L then R; the matches assumed the stored one. */
const magnification = (values: [number, number], sigmas: [number, number]): SelfCalibration["magnification"] => {
  const of = (i: 0 | 1) => {
    const stored = [9.13, 9.08][i]!, value = values[i], sigma = sigmas[i], pinned = sigma <= MAGNIFICATION_SIGMA;
    return { stored, value, sigma, pinned, applies: pinned && Math.abs(value / stored - 1) <= MAX_MAGNIFICATION_CHANGE };
  };
  return { L: of(0), R: of(1) };
};

const without = (...names: DriftParameter[]) => DRIFT_PARAMETERS.filter(name => !names.includes(name));

function grid(done: number, skip: number[] = []): SelfCalibration["grid"] {
  const plan = plannedGrid(boxOf(RANGE), 5, 5);
  return {
    ...plan,
    points: plan.points.map((at, i) => i >= done ? at
      : skip.includes(i) ? { ...at, state: "skipped" as const, fault: { code: "no_match", message: "The R fovea was not found in the wide view." } }
      : { ...at, state: "sampled" as const }),
  };
}

/** Residuals over the poses done so far: a turn and a shift before, scatter after. */
function residuals(poses: number, scatter = 0.12, outliers = 0): ResidualArrow[] {
  const plan = plannedGrid(boxOf(RANGE), 5, 5).points;
  const wobble = (i: number, k: number) => Math.sin(i * 12.9898 + k * 78.233);
  return plan.slice(0, poses).flatMap(({ pan, tilt }, pose) =>
    Array.from({ length: 14 }, (_, i): ResidualArrow => {
      const n = pose * 14 + i, eye = i % 2 ? "R" as const : "L" as const, side = eye === "L" ? 1 : -1;
      const at = { x: 720 + pan * 55.8 + 52 * wobble(n, 1), y: 540 - tilt * 55.3 + 38 * wobble(n, 2) };
      return {
        eye, at, inlier: i >= outliers,
        before: { x: 5 + side * 0.006 * (at.y - 540), y: side * 4 - side * 0.006 * (at.x - 720) },
        after: { x: scatter * wobble(n, 3), y: scatter * wobble(n, 4) },
      };
    })).slice(0, 400);
}

const DONE: SelfCalibration = {
  ...NO_SELF_CALIBRATION, index: 25, total: 25, grid: grid(25), box: boxOf(RANGE), samples: 1064, poses: 25,
  estimate: estimate([1.94, 0.41, -1.12, 2.35, 5.8, -3.9], [0.06, 9.8, 0.06, 0.06, 0.66, 0.66]), applies: without("vergence"), magnification: magnification([8.96, 8.94], [4e-4, 5e-4]), inlierRatio: 0.97, residuals: residuals(25),
};

export const STATES: Record<string, SelfCalibration> = {
  "Never run": NO_SELF_CALIBRATION,
  "Running, first poses": { ...NO_SELF_CALIBRATION, phase: "running", index: 2, total: 25, grid: grid(1), box: boxOf(RANGE), samples: 44, poses: 1,
    estimate: estimate([1.4, 0.1, -0.8, 1.9, 0.4, -0.2], [0.3, 9.9, 0.3, 0.3, 8.4, 8.4], ["gaze", "vergence", "tiltL", "tiltR", "rollL", "rollR"]),
    applies: without("vergence"), magnification: magnification([9.3, 8.7], [0.031, 0.12]), inlierRatio: 0.98, residuals: residuals(1), applyFault: { code: "drift_unobservable", message: "22 features at 1 poses; at least 20 at 6 are needed." } },
  "Running, a pose skipped": { ...DONE, phase: "running", index: 16, grid: grid(15, [7]), samples: 602, poses: 14, residuals: residuals(15),
    lastFault: { code: "no_match", message: "The R fovea was not found in the wide view." } },
  "Measured": DONE,
  "Saved": { ...DONE, applied: true },
  "One zoom weak, one too far": { ...DONE, magnification: magnification([9.05, 9.71], [3.4e-3, 6e-4]) },
  "Measured with a known range": { ...DONE, index: 33, total: 33, knownRange: 4.2,
    estimate: estimate([1.94, 0.88, -1.12, 2.35, 5.8, -3.9], [0.06, 0.14, 0.06, 0.06, 0.66, 0.66], []), applies: [...DRIFT_PARAMETERS] },
  "Rolls inconsistent, not applied": { ...DONE, applies: without("vergence", "rollL", "rollR"),
    estimate: estimate([1.94, 0.41, -1.12, 2.35, 5.8, -3.9], [0.06, 9.8, 0.06, 0.06, 0.66, 0.66], ["vergence"], ["rollL", "rollR"]) },
  "A roll inconsistent, blocks Apply": { ...DONE,
    estimate: estimate([1.94, 0.41, -1.12, 2.35, 5.8, -3.9], [0.06, 9.8, 0.06, 0.06, 0.66, 0.66], ["vergence"], ["rollL"]),
    applyFault: { code: "drift_unobservable", message: "rollL differs between poses by 2.10 mrad; its sigma is 0.66 mrad." } },
  "Poses skipped": { ...DONE, grid: grid(25, [0, 4, 9]), poses: 22, lastFault: { code: "no_match", message: "The R fovea was not found in the wide view." } },
  "A roll not pinned": { ...DONE, samples: 212, estimate: estimate([1.94, 0.41, -1.12, 2.35, 5.8, -3.9], [0.11, 9.8, 0.12, 0.12, 1.9, 0.8], ["vergence", "rollL"]),
    applyFault: { code: "drift_unobservable", message: "Not pinned: rollL ± 1.90 mrad." } },
  "Matches disagree": { ...DONE, inlierRatio: 0.31, residuals: residuals(25, 6, 9),
    applyFault: { code: "matches_disagree", message: "Only 31 % of the matches agree on one drift." } },
  "Too large a change": { ...DONE, estimate: estimate([1.94, 0.41, -12.6, 2.35, 5.8, -3.9], [0.06, 9.8, 0.06, 0.06, 0.66, 0.66]),
    applyFault: { code: "drift_jump", message: "tiltL would change by -12.00 mrad; the limit is 10.00 mrad." } },
  "Stopped": { ...DONE, index: 12, grid: grid(11), samples: 470, poses: 11, residuals: residuals(11),
    lastFault: { code: "stopped", message: "The self-calibration was stopped." } },
  "Mirrors switched off": { ...DONE, index: 5, grid: grid(4), samples: 170, poses: 4, residuals: residuals(4),
    estimate: estimate([1.8, 0.3, -1.0, 2.2, 4.1, -2.6], [0.15, 9.9, 0.15, 0.15, 3.2, 3.2], ["vergence", "rollL", "rollR"]),
    lastFault: { code: "halted", message: "The mirror output is switched off." },
    applyFault: { code: "drift_unobservable", message: "80 features at 4 poses; at least 20 at 6 are needed." } },
};
