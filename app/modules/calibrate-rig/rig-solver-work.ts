// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The solver's side of a run: takes each pose as it is captured, says what it
// pins, and solves them all in the end. Runs in the worker, or in place in tests.

import type { RigCapture, RigFrame } from "@lib/rig-model";
import { createRigPreview } from "@lib/rig-preview";
import { solveAndJudge, toleranceOf, type RigEstimate, type RigSolution } from "@lib/rig-solve";
import type { RigCoverageMap, RigReading } from "./contract";

export type RigTerms = Pick<RigCapture, "half" | "scale" | "baselineMm" | "platform" | "fullStep">;
export type SolverIn = { id: number } & ({ kind: "open"; terms: RigTerms } | { kind: "add"; pose: RigFrame[] } | { kind: "solve" });
export type SolverOut = { id: number } & ({ value: unknown } | { error: { code: string; message: string } });

/** Every quantity that has a tolerance, by name. `apart`: those the halves of the capture disagree on. */
export function readingOf({ names, x, covariance, derived, verdicts }: RigEstimate, residual: number, apart: object = {}): RigReading {
  const at = new Map(names.map((n, i) => [n, i]));
  return {
    residual,
    quantities: Object.entries(verdicts).map(([name, verdict]) => {
      const i = at.get(name), { value, sigma } = i === undefined ? derived[name]! : { value: x[i]!, sigma: Math.sqrt(covariance[i * (names.length + 1)]!) };
      return { name, value, sigma, tolerance: toleranceOf(name), verdict: verdict !== "pinned" && name in apart ? "inconsistent" : verdict };
    }),
  };
}

export function createSolverWork(terms: RigTerms) {
  const preview = createRigPreview(terms), frames: RigFrame[] = [];
  return {
    add(pose: RigFrame[]): { reading: RigReading; coverage: RigCoverageMap } | null {
      frames.push(...pose);
      const got = preview.add(pose);
      if (!got) return null;
      const { poses, sensor, travel } = got.coverage;
      return { reading: readingOf(got, got.medianResidual), coverage: { poses, sensor: [...sensor], travel: { L: [...travel.L], R: [...travel.R] } } };
    },
    solve(): { reading: RigReading; solution: RigSolution } {
      const solution = solveAndJudge({ ...terms, half: [...terms.half], frames });
      return { reading: readingOf(solution, solution.rms, solution.checks.apart), solution };
    },
  };
}
