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
import type { ScaleSource } from "@lib/target-pattern";

export type RigFault = { code: string; message: string };
export type Role = "C" | "L" | "R";
export type Progress = { index: number; of: number };
/** `inconsistent`: parts of the capture disagree on it by more than chance. */
export type RigVerdictName = "pinned" | "weak" | "inconsistent" | "unobservable";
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
  /** Poses and mirror visits the solve did not see, predicted from it. */
  holdout: { poses: number; visits: number; foveaMrad: number | null; widePx: number | null };
  reading: RigReading;
  solveMs: number;
};

/** `waiting`: for the operator to do what `next` says and call `nextPlacement`. */
export type RigPhase = "idle" | "showing" | "capturing" | "waiting" | "solving";

/** `datum_changed`: homed or zeroed while the run went on, so its angles count for nothing from there on.
 *  `snap_unsupported`: poses are not on whole full steps. `unidentified`: it has no `id`. */
export type PlatformNote = "datum_changed" | "snap_unsupported" | "unidentified";

export type RigRun = {
  phase: RigPhase;
  /** Null before a run. Without one, what depends on it stays unobservable. */
  platform: boolean | null;
  /** What the platform calls itself; null for none, or for one that is not identified. */
  platformId: string | null;
  platformNotes: PlatformNote[];
  placement: Progress;
  pose: Progress;
  visit: Progress;
  /** What the operator does before `nextPlacement`: stand the display at another distance, turn it
   *  upside down where it is, or give it another distance and tilt. `release_platform`: someone else drives
   *  the platform; the run goes on with the same pose. `resume_output`: the mirror output went off; the run
   *  goes on with the step that interrupted, once the output is on. */
  next: "move_display" | "turn_display" | "tilt_display" | "release_platform" | "resume_output" | null;
  /** The placement before `next` failed and is taken again; `lastFault` says why. */
  repeat: boolean;
  /** In the last picture of each camera. */
  dots: { C: number | null; L: number | null; R: number | null };
  /** Dots of the whole target; null before it is drawn. */
  targetDots: number | null;
  /** What sets the millimetres; null before the first pose. */
  scale: ScaleSource | null;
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
  phase: "idle", platform: null, platformId: null, platformNotes: [],
  placement: { index: 0, of: 0 }, pose: { index: 0, of: 0 }, visit: { index: 0, of: 0 }, next: null, repeat: false,
  dots: { C: null, L: null, R: null }, targetDots: null, scale: null, exposureUs: { C: null, L: null, R: null }, bloomPx: { C: null, L: null, R: null },
  preview: null, coverage: null, faults: {}, lastFault: null, warnings: [], result: null, evidence: null,
});

export const MAX_PLACEMENTS = 12;

/** The dots of each camera's last picture as x, y, x, y …, px of its raw frame; empty once it looks elsewhere. */
export type RigSeen = { [role in Role]: number[] };
export const NONE_SEEN: RigSeen = Object.freeze({ C: [], L: [], R: [] });

/** The accessory that carries the rig. `unavailable`: `reason` is its own, such as "Not homed". */
export type RigPlatform = { state: "absent" | "ready" | "unavailable" | "ambiguous"; name: string; reason: string };
export const NO_PLATFORM: RigPlatform = Object.freeze({ state: "absent", name: "", reason: "" });

/** One saved number and what Apply makes of it. Lens: px; `baseline`: mm; `<eye>.zoom`; `<eye>.drift.x|y|roll`: rad;
 *  `<eye>.pointing`: rad, what the calibration misses the held-out pictures by, rms. */
export type RigChange = { name: string; from: number | null; to: number | null };
/** `stale`: measured through other steering. */
export type MirrorDynamicsState = "none" | "current" | "stale";
/** What `apply` would write after a solve: the lens, both eyes and the baseline as one set, or nothing. */
export type RigApply = {
  changes: RigChange[];
  /** Judged quantities that are not pinned; any of them holds the whole set. */
  held: string[];
  /** Why `apply` writes nothing. */
  fault: RigFault | null;
  /** Mirror Dynamics now; `apply` makes a current one stale. */
  mirrorDynamics: MirrorDynamicsState;
  saved: boolean;
  /** It was saved, then reverted. */
  reverted: boolean;
};

/** The set the newest run or its `revert` wrote. */
export type RigSaved = {
  action: "applied" | "reverted";
  at: string;
  /** `pending`: the controller takes it when the mirror output goes off. `local`: the controller did not take it. */
  controller: "saved" | "pending" | "local";
  /** Why the controller did not take it. */
  refusal: RigFault | null;
  mirrorDynamics: MirrorDynamicsState;
  /** Why `revert` writes nothing; null = it would. */
  held: RigFault | null;
};

/** Until the session has looked at the rig. */
export const NOT_READY: RigFault = Object.freeze({ code: "not_ready", message: "The app is not ready." });

export const calibrateRig = defineContract({
  hardware: true,
  state: {
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
  },
  telemetry: {
    /** Open, with its cameras; `blocked` says whether a run can start. */
    ready: false as boolean,
    /** `halted` while the mirror output is off, then `waiting` until Continue or a new run. */
    motion_status: null as StatusView | null,
    /** Why `start` would be refused; null when it would run. */
    blocked: NOT_READY as RigFault | null,
    platform: NO_PLATFORM as RigPlatform,
    run: NO_RUN as RigRun,
    seen: NONE_SEEN as RigSeen,
    /** Null before a solve. */
    apply: null as RigApply | null,
    saved: null as RigSaved | null,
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
    /** Writes the whole set. Fails with `nothing_solved`, `busy`, `solve_diverged`, `solves_disagree`, `not_pinned`, `not_judged`,
     *  `worse_than_saved`, `baseline_changed` or `already_applied`. */
    apply: cmd(),
    /** Writes back the calibration the newest run replaced. Fails with `nothing_saved`, `changed_since`, `no_controller` or `busy`. */
    revert: cmd(),
    /** Sends the controller the set it is owed. Fails with `no_controller`, `busy` or the controller's own reason. */
    resend: cmd(),
  },
});

export type CalibrateRigContract = typeof calibrateRig;
