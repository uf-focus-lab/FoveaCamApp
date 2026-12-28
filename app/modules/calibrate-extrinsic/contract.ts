// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the calibrate-extrinsic session — a 3-step wizard building
// the per-fovea extrinsic dataset. `records` are plain serializable data, so
// they ride telemetry directly. Behavior spec: docs/spec/application/calibrate-extrinsic.md.

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import {
  pidOverrideCmd,
  pidOverrideState,
} from "@lib/orchestrator/pid-override-contract";
import type { Point2d, Point3d, Size } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import type { StatusView } from "@lib/motion-status";
import { captureCommands, captureTelemetry, recordingCommands, recordingTelemetry } from "@lib/orchestrator/contracts";
import { NO_SHORT, type EyeRefusals } from "@lib/mirror-refusal";
import type { PlatformAngles, PlatformBox } from "@lib/platform";

export type TrackerRecord = { img_pts: Point2d[]; obj_pts: Point3d[] };
export type ExtrinsicRecord = {
  L: TrackerRecord & { voltage: Point2d };
  C: TrackerRecord & {
    angle: Point2d;
    /** Measured-magnification inputs on the wide camera (both optional; spec
     *  §capture-measurements). `side_pts`: the wide view of the side markers;
     *  `marker`: the marker sizes at capture (fallback). */
    side_pts?: { L?: Point2d[]; R?: Point2d[] };
    marker?: { side_mm: number; center_mm: number };
  };
  R: TrackerRecord & { voltage: Point2d };
};

export type DetectionView = { points: Point2d[] } | null;

/** FIN-step fit-quality stats: sample
 *  count vs the fit-gate minimum + per-record volt-space residuals (predicted
 *  vs recorded voltage at each record's angle) + per-eye RMS. */
export type FinStats = {
  samples: number;
  minSamples: number;
  residuals: Array<{ L: number | null; R: number | null }>;
  rmsL: number | null;
  rmsR: number | null;
};

export type { PlatformAngles, PlatformBox };
export type SequenceFault = { code: string; message: string };
export type SkippedPoint = PlatformAngles & { index: number; fault: SequenceFault };
/** In the order they are walked. `pending` also names the current one and one a stop interrupted. */
export type SequencePoint = PlatformAngles & { state: "pending" | "sampled" | "skipped"; fault?: SequenceFault };
export type SequenceGrid = { cols: number; rows: number; points: SequencePoint[] };
export const MAX_GRID_POINTS = 400;
export type PlatformSequence = {
  phase: "idle" | "limits" | "zigzag";
  /** Moves tried, or the grid point, from 1. */
  index: number;
  /** The last grid since `findLimits`. */
  grid: SequenceGrid | null;
  /** Of the last failed point or the sequence itself. */
  lastFault: SequenceFault | null;
  /** The angles both mirrors can follow; null until `findLimits` found them. */
  box: PlatformBox | null;
};

export const calibrateExtrinsic = defineContract({
  hardware: true,
  state: {
    step: "CAL" as "CAL" | "FIN" | "PRV",
    targetId: { L: 1, C: 0, R: 2 },
    /** Per-eye PID-node OVERRIDE slots (reusable fragment,
     *  `@lib/orchestrator/pid-override-contract`): a CAL-step drag on `PosView`
     *  pins that eye's servo output at the dragged pose (control law held reset);
     *  the renderer reads it back via `usePidOverride`. Two named instances
     *  because each eye is a separate PID node — `applyPidOverride` stays generic. */
    pidOverrideL: pidOverrideState<Pos>(),
    pidOverrideR: pidOverrideState<Pos>(),
    /** Leased camera serials per role — raw previews bind to the
     *  `camera:<serial>` pipe via `usePipeView`. Set on acquire. */
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    /** The leased triple's config store path (`["triples", <hash>]`), or []
     *  pre-lease — the renderer opens this doc reactively to read the per-triple
     *  `baseline_mm` for LIVE marker spacing (`useTripleBaseline`). Set on acquire. */
    configPath: [] as string[],
    /** CAL visual-servo gain (velocity-form: `startServo`'s single `kp`, which
     *  maps to `ki` internally — kp/kd are structurally 0 in this control law).
     *  Drawer-tunable; the session restarts the servo (debounced) on change —
     *  the servo re-seeds from the live pose, so retuning never snaps. */
    servoGain: 16,
  },
  telemetry: {
    /** Refused mirror target per eye, until the next accepted follow. */
    refused: { L: null, R: null } as EyeRefusals,
    /** How far each eye stops short of the Preview step's target, degrees; null: it reaches it, or the step is another. */
    short: { ...NO_SHORT },
    /** `halted` while the mirror output is off, then `waiting` until `follow` or another command that moves the mirrors. */
    motion_status: null as StatusView | null,
    ready: false as boolean,
    detection: { L: null, C: null, R: null } as Record<"L" | "C" | "R", DetectionView>,
    /** Per-role detection FRESHNESS: false once a
     *  role's last detection is older than the staleness bound — a frozen
     *  tracker (camera loss) must not stay capturable. */
    detectionFresh: { L: false, C: false, R: false } as Record<"L" | "C" | "R", boolean>,
    /** Tracked center-marker centroid in WIDE sensor px, with the frame size
     *  riding along (the FrameCursor overlay's coordinate frame). Null while
     *  the center tracker holds no target. */
    center_cursor: null as (Point2d & Size) | null,
    /** That centroid's wide-camera angle via the undistort mapping (radians) —
     *  the crosshair's degree readout. Null while the center
     *  tracker holds no target (intrinsics are guaranteed loaded while the
     *  session runs — activation fails closed without them). */
    center_angle: null as Point2d | null,
    /** LIVE modelled mirror pose (the PosView record head) — fed at a fixed
     *  throttle from the motion node, so the head tracks servo motion + drags
     *  in realtime. Null = no controller bound. */
    mirror: null as { left: Pos; right: Pos } | null,
    /** FIN fit-quality stats — null until a finalize ran. */
    fin: null as FinStats | null,
    records: [] as ExtrinsicRecord[],
    /** Both L/R regressions fit successfully (gates "Preview Results"). */
    finalized: false as boolean,
    /** Persisted to the real `calibrate-extrinsic` store paths. */
    saved: false as boolean,
    /** PRV step's live drag-test state; null fields until first drag. */
    preview: {
      pos: { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } } as { L: Pos; R: Pos },
      cursor_l: null as Point2d | null,
      cursor_r: null as Point2d | null,
    },
    sequence: { phase: "idle", index: 0, grid: null, lastFault: null, box: null } as PlatformSequence,
    // Recording.
    ...captureTelemetry(),
    ...recordingTelemetry(),
  },
  // No session frames: the raw L/C/R previews bind the `camera:<serial>` pipe
  // via `usePipeView`; detections/overlays ride telemetry.
  frames: [] as const,
  commands: {
    /** Follow the markers again after the mirror output went off. Opening the app starts it. */
    follow: cmd(),
    setTargetId: cmd<{ role: "L" | "C" | "R"; id: number }>(),
    /** Per-eye override slot drivers (reusable `pidOverride` fragment): `{ value }`
     *  pins that eye's output (engage/update), `{ release: true }` resumes control
     *  (the servo node's `seed` keeps it continuous). Driven by `usePidOverride`;
     *  only meaningful in the CAL step (the only step running `startServo`). */
    pidOverrideL: pidOverrideCmd<Pos>(),
    pidOverrideR: pidOverrideCmd<Pos>(),
    /** Record the tracked L/C/R markers as one sample; `samples` counts it. Fails with
     *  `no_marker`, `not_settled` or `servo_at_limit` instead of recording a bad one. */
    capture: cmd<void, { samples: number }>(),
    /** Move the platform out from centre along each axis until an eye cannot follow. `step` in degrees, default 1. */
    findLimits: cmd<{ step?: number }, PlatformBox>(),
    /** Capture a grid inside the box `findLimits` found; failed points are skipped. */
    runZigzag: cmd<{ cols: number; rows: number; step?: number }, { captured: number; skipped: SkippedPoint[] }>(),
    /** End the running sequence and stop the platform; the samples stay. */
    stopSequence: cmd(),
    removeRecord: cmd<{ index: number }>(),
    clearRecords: cmd(),
    /** CAL -> FIN: also kicks off the L/R regression fit. */
    finalize: cmd(),
    setStep: cmd<{ step: "CAL" | "FIN" | "PRV" }>(),
    /** PRV: drag on the center view to test the fitted regressions —
     *  actuates both mirrors to the predicted volts for that angle. */
    setPreviewTarget: cmd<{ p: Point2d }>(),
    /** Persist `records` to the real `calibrate-extrinsic` store paths. */
    confirm: cmd(),
    // Recording: the raw L/C/R streams.
    ...captureCommands(),
    ...recordingCommands(),
  },
});

export type CalibrateExtrinsicContract = typeof calibrateExtrinsic;
