// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the calibrate-drift session: measures and persists each
// fovea's drift, either while a marker servo holds the eyes on their markers or
// from any still scene over a grid of mirror poses.

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import {
  pidOverrideCmd,
  pidOverrideState,
} from "@lib/orchestrator/pid-override-contract";
import type { Point2d } from "core/Geometry";
import type { Eye, Pos } from "@lib/eyes";
import type { StatusView } from "@lib/motion-status";
import type { EyeDrifts } from "@lib/pointing-drift";
import type { DriftFault, DriftParameter, ParameterEstimate } from "@lib/drift-solve";
import type { PointingErrorMap } from "@lib/pointing-error-map";
import type { SampleStats } from "@lib/orchestrator/stats";
import type { PlatformBox, SequenceFault, SequenceGrid } from "@modules/calibrate-extrinsic/contract";
import { captureCommands, captureTelemetry, recordingCommands, recordingTelemetry } from "@lib/orchestrator/contracts";

/** Live per-camera detection overlay — a generic point list (the matched
 *  marker's 4 corners), same simplification as calibrate-intrinsic. */
export type DetectionView = { points: Point2d[] } | null;

/** One eye's fovea-to-wide magnification: the stored one and the one the scene shows. */
export type MagnificationEstimate = {
  stored: number | null;
  value: number;
  /** One sigma as a fraction of `value`. */
  sigma: number;
  pinned: boolean;
  /** `applyDrift` stores `value`; otherwise `stored` stays. */
  applies: boolean;
};

/** Model minus observation at one match, wide px. */
export type ResidualArrow = { eye: Eye; at: Point2d; before: Point2d; after: Point2d; inlier: boolean };

export type SelfCalibration = {
  phase: "idle" | "running";
  /** The pose under way, from 1. */
  index: number;
  total: number;
  /** The grid as the map draws it: degrees, tilt up. */
  grid: SequenceGrid | null;
  box: PlatformBox | null;
  samples: number;
  /** Poses that count: both eyes found, with shared features. */
  poses: number;
  /** Poses looked at so far, and at how many of them each eye was found in the wide view. */
  visited: number;
  found: Record<Eye, number>;
  /** Part of the grid's area inside the outline of each eye's poses, 0 to 1. */
  coverage: Record<Eye, number> | null;
  estimate: Record<DriftParameter, ParameterEstimate> | null;
  /** The parameters `applyDrift` stores; the others keep their saved value. */
  applies: DriftParameter[];
  magnification: Record<Eye, MagnificationEstimate> | null;
  inlierRatio: number | null;
  residuals: ResidualArrow[];
  /** What the steering fits themselves miss over the mirror angle; shown, never stored. */
  errorMap: PointingErrorMap | null;
  /** Kernel time of each eye's match worker per answered frame, ms, over the run. */
  matchMs: Record<Eye, SampleStats | null> | null;
  /** Range of the target on the wide axis, m; null = none given. */
  knownRange: number | null;
  /** Of the last skipped pose or the sequence itself. */
  lastFault: SequenceFault | null;
  /** Why the estimate may not be applied; null once it may, or before there is one. */
  applyFault: DriftFault | null;
  /** This estimate is the saved drift. */
  applied: boolean;
};

export type SelfCalibrationResult = {
  sampled: number;
  skipped: number;
  estimate: Record<DriftParameter, ParameterEstimate> | null;
  /** What keeps `applyDrift` from saving it, or null. */
  fault: DriftFault | null;
};

export const NO_SELF_CALIBRATION: SelfCalibration = Object.freeze({
  phase: "idle", index: 0, total: 0, grid: null, box: null, samples: 0, poses: 0,
  visited: 0, found: { L: 0, R: 0 }, coverage: null, estimate: null, applies: [], magnification: null, inlierRatio: null,
  residuals: [], errorMap: null, matchMs: null, knownRange: null, lastFault: null, applyFault: null, applied: false,
});

export const calibrateDrift = defineContract({
  hardware: true,
  state: {
    targetId: { L: 1, C: 0, R: 2 },
    /** Per-eye servo override slots, in own angles (rad): a pad drag pins that
     *  eye's servo output at the dragged angle. */
    pidOverrideL: pidOverrideState<Pos>(),
    pidOverrideR: pidOverrideState<Pos>(),
    /** Leased camera serials per role — the renderer binds raw previews
     *  to the `camera:<serial>` pipe via `usePipeView`. Set on acquire. */
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    /** The leased triple's config store path (`["triples", <hash>]`), or []
     *  pre-lease — the renderer opens this doc reactively to read the per-triple
     *  `baseline_mm` for LIVE marker spacing (`useTripleBaseline`). Set on
     *  acquire. */
    configPath: [] as string[],
    /** Fraction of each eye's angular marker offset the servo removes per
     *  detection; a change restarts the servo from the live pose. */
    servoGain: 0.5,
  },
  telemetry: {
    /** `halted` while the mirror output is off, then `waiting` until `follow` or another command that moves the mirrors. */
    motion_status: null as StatusView | null,
    ready: false as boolean,
    detection: { L: null, C: null, R: null } as Record<"L" | "C" | "R", DetectionView>,
    /** Wide-camera angle the center tracker currently sees (drives the
     *  drift derivation and the servo's origin), or null with no target. */
    center_angle: null as Point2d | null,
    /** Live-derived drift (what "Update Drift" would write), per fovea. */
    derived: { L: null, R: null } as EyeDrifts,
    /** Modelled mirror pose per eye in raw own angles (rad, no drift); null
     *  before any plan. */
    mirror: null as { left: Pos; right: Pos } | null,
    /** Half the wide camera's angular field (rad), the pads' extent; null
     *  without a wide calibration. */
    field: null as number | null,
    /** Currently-saved drift (the triple config's `drift_l`/`drift_r`). */
    saved: { L: null, R: null } as EyeDrifts,
    selfCalibration: NO_SELF_CALIBRATION as SelfCalibration,
    // Recording.
    ...captureTelemetry(),
    ...recordingTelemetry(),
  },
  // No session frames: the raw L/C/R previews bind the `camera:<serial>` pipe
  // via `usePipeView`; marker overlays are drawn from the
  // `detection` telemetry, not frames.
  frames: [] as const,
  commands: {
    /** Follow the markers again after the mirror output went off. Opening the app starts it. */
    follow: cmd(),
    setTargetId: cmd<{ role: "L" | "C" | "R"; id: number }>(),
    /** Per-eye override slot drivers (reusable `pidOverride` fragment): `{ value }`
     *  pins that eye's output (engage/update), `{ release: true }` resumes control
     *  (the servo node's `seed` keeps it continuous). Driven by `usePidOverride`. */
    pidOverrideL: pidOverrideCmd<Pos>(),
    pidOverrideR: pidOverrideCmd<Pos>(),
    /** Commit the live-derived drift to the triple's persisted config. */
    updateDrift: cmd<{ role: "L" | "R" | "ALL" }>(),
    /** Clear a fovea's saved drift. */
    clearDrift: cmd<{ role: "L" | "R" | "ALL" }>(),
    /** Look at a grid of directions with both eyes and solve the drift from what all three cameras see; no marker needed.
     *  `cols` and `rows` default to 5, `rangeX` and `rangeY` (half spans, radians) to 0.13 and 0.11. `knownRange` is the
     *  distance in metres to a target at the centre of the wide view, which from about 3.5 m on also pins the vergence offset.
     *  Call it with a `doneMs` of 180000: a run may outlast the default minute. */
    selfCalibrate: cmd<{ cols?: number; rows?: number; rangeX?: number; rangeY?: number; knownRange?: number }, SelfCalibrationResult>(),
    /** End the running self-calibration; what it measured so far stays. */
    stopSequence: cmd(),
    /** Save the parameters that `applies` lists, and each magnification that `applies`; the others keep their saved values. Returns the drift now saved.
     *  Fails with `drift_unobservable`, `drift_jump` or `matches_disagree`. */
    applyDrift: cmd<void, EyeDrifts>(),
    /** The saved drift per eye and the last self-calibration's estimate, in radians. */
    getDrift: cmd<void, { saved: EyeDrifts; estimate: Record<DriftParameter, ParameterEstimate> | null }>(),
    // Recording: records the raw L/C/R sensor streams (advert-verbatim, the
    // OBVIOUS default set).
    ...captureCommands(),
    ...recordingCommands(),
  },
});

export type CalibrateDriftContract = typeof calibrateDrift;
