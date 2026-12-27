// The capture sequence over a simulated rig, and what its solve recovered.

import { readFileSync } from "node:fs";
import { createCaptureSequence, type EvidenceLog, type RigSolver } from "@modules/calibrate-rig/capture-sequence";
import type { RigReading, RigRun } from "@modules/calibrate-rig/contract";
import { midway } from "@modules/calibrate-rig/view";
import { createSolverWork, type RigTerms } from "@modules/calibrate-rig/rig-solver-work";
import { parameterNames, targetAt } from "@lib/rig-model";
import { namedQuantities } from "@lib/rig-solve";
import { placedAt, simulateRig, type SimulationOptions } from "./simulated-rig";

const { oracle } = JSON.parse(readFileSync(new URL("../fixtures/rig-solve.json", import.meta.url), "utf8")).cases[0] as { oracle: { x: number[] } };
/** What a fair calibration in force has wrong: up to 3 mrad of pointing. */
const IN_FORCE = { "wide.f": 12, "wide.cx": 2, "L.rx": 1.5e-3, "L.ry": -1e-3, "R.rx": -1e-3, "R.ry": 1.2e-3, "L.Tx0": 2e-4, "R.Ty1": -2e-4 };

export const facing = (z: number, turned = false): number[] => [-0.015, 0.0126, turned ? Math.PI - 0.03 : -0.03, 8, -11, z];

export interface HarnessOptions extends Partial<SimulationOptions> {
  /** rx, ry, rz, x, y, z of the display at each placement. */
  placements: number[][];
  log?: EvidenceLog;
  solver?(terms: RigTerms): RigSolver;
}

export function captureHarness({ placements, log, solver, ...options }: HarnessOptions) {
  const x = placedAt(oracle.x, placements), sim = simulateRig({ x, inForce: IN_FORCE, platform: false, ...options });
  const runs: RigRun[] = [], lines: Record<string, unknown>[] = [];
  const memory: EvidenceLog = { path: "memory", bytes: 0, write: line => { lines.push(line as never); }, close: async () => {} };
  const previewMs: number[] = [];
  let moves = 0;
  const sequence = createCaptureSequence({
    connectors: () => sim.fake.connectors, blocked: () => null, open: async () => sim.rig, evidence: async () => log ?? memory,
    solver: solver ?? (terms => {
      const work = createSolverWork(terms);
      return {
        async add(pose) { const started = performance.now(), got = work.add(pose); previewMs.push(performance.now() - started); return got; },
        solve: async () => work.solve(), close() {},
      };
    }),
    publish(run) {
      const asks = run.phase === "waiting" && !midway(run.next) && runs.at(-1)?.phase !== "waiting";
      runs.push(run);
      // The operator moves the display at once, and gives up on one that is not seen.
      if (asks && ++moves > placements.length) void sequence.stop();
      else if (asks) setTimeout(() => { sim.placement = run.placement.index; sequence.nextPlacement(); });
    },
    sleep: () => new Promise(resolve => setTimeout(resolve, 1)),
  });
  return { sim, sequence, runs, lines, previewMs, x };
}

export interface Recovered {
  name: string;
  truth: number;
  error: number;
  sigma: number;
  verdict: string;
}

/** Found minus true of every quantity with a verdict. */
export function recovered(reading: RigReading, x: Float64Array): Recovered[] {
  const names = parameterNames((x.length - targetAt(0)) / 6), named = namedQuantities(x);
  return reading.quantities.map(({ name, value, sigma, verdict }) => {
    const truth = named[name] ?? x[names.indexOf(name)]!;
    return { name, truth, error: value - truth, sigma, verdict };
  });
}
