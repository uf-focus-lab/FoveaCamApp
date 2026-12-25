// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary of the calibrate-rig session: one capture run over a target
// on a display, and the solve of the whole rig from it.
// spec: docs/spec/application/calibrate-rig.md

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { StatusView } from "@lib/motion-status";

export type RigFault = { code: string; message: string };
export type Role = "C" | "L" | "R";
export type Progress = { index: number; of: number };
export type RigVerdictName = "pinned" | "weak" | "unobservable";
export type RigQuantity = { name: string; value: number; sigma: number; tolerance: number; verdict: RigVerdictName };

/** What the run knows so far, or knows in the end. mm, px and rad. */
export type RigReading = {
  quantities: RigQuantity[];
  /** What the dots miss the model by, in sigma: the median while it runs, the rms of the solve. About 1 when the model fits. */
  residual: number;
};

export type RigCoverageMap = {
  poses: number;
  /** Dots per cell of the wide sensor, 16 across and 12 down. */
  sensor: number[];
  /** Visits per cell of each eye's ±155 V, 8 by 8. */
  travel: { L: number[]; R: number[] };
};

export type RigRunResult = {
  /** Finished ones. */
  placements: number;
  poses: number;
  visits: number;
  /** Of the pictures left out, by code. */
  skipped: { [code: string]: number };
  /** What ended the capture before its plan did; `stopped` for the operator. */
  ended: RigFault | null;
  /** What the solver finds wrong with the capture or the model. */
  faults: string[];
  /** Poses whose platform angle is off by half a full step or more. */
  slipped: number[];
  /** Poses the solve did not see, predicted from it. */
  holdout: { poses: number; foveaMrad: number | null; widePx: number | null };
  reading: RigReading;
  solveMs: number;
};

/** `waiting`: for the operator to move the display and call `nextPlacement`. */
export type RigPhase = "idle" | "showing" | "capturing" | "waiting" | "solving";

export type RigRun = {
  phase: RigPhase;
  /** The mirror output is off; the run goes on once it is back. */
  halted: boolean;
  /** Null before a run. Without one, what depends on it stays unobservable. */
  platform: boolean | null;
  placement: Progress;
  pose: Progress;
  visit: Progress;
  /** What the operator does before `nextPlacement`: stand the display at another distance, turn it
   *  upside down where it is, or give it another distance and tilt. */
  next: "move_display" | "turn_display" | "tilt_display" | null;
  /** In the last picture of each camera. */
  dots: { C: number | null; L: number | null; R: number | null };
  exposureUs: { C: number | null; L: number | null; R: number | null };
  /** How far the dots move at half the exposure, px. */
  bloomPx: { C: number | null; L: number | null; R: number | null };
  preview: RigReading | null;
  coverage: RigCoverageMap | null;
  /** Pictures left out so far, by code. */
  faults: { [code: string]: number };
  lastFault: RigFault | null;
  /** Of the display: usable, with less than it could give. */
  warnings: string[];
  result: RigRunResult | null;
  /** The detector's results, for scripts/rig-solve.py. */
  evidence: { path: string; bytes: number } | null;
};

export const NO_RUN: RigRun = Object.freeze({
  phase: "idle", halted: false, platform: null,
  placement: { index: 0, of: 0 }, pose: { index: 0, of: 0 }, visit: { index: 0, of: 0 }, next: null,
  dots: { C: null, L: null, R: null }, exposureUs: { C: null, L: null, R: null }, bloomPx: { C: null, L: null, R: null },
  preview: null, coverage: null, faults: {}, lastFault: null, warnings: [], result: null, evidence: null,
});

export const MAX_PLACEMENTS = 12;

export const calibrateRig = defineContract({
  state: {
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
  },
  telemetry: {
    ready: false as boolean,
    /** `halted` while the mirror output is off. */
    motion_status: null as StatusView | null,
    /** Why `start` would be refused; null when it would run. */
    blocked: null as RigFault | null,
    run: NO_RUN as RigRun,
  },
  frames: [] as const,
  commands: {
    /** One whole run; resolves when it is solved. */
    start: cmd<{ placements?: number }, RigRunResult>(),
    /** Ends the capture and solves what it has; while solving, ends the solve. */
    stop: cmd(),
    /** The display stands where the run may go on. */
    nextPlacement: cmd(),
    status: cmd<void, RigRun>(),
  },
});
