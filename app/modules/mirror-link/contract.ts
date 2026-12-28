// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the mirror-link session — a calibrated L/C/R triple whose
// two fovea mirrors trace a periodic SCAN PATTERN (ring / sawtooth / snake)
// streamed by the motion node, with exposures triggered at fixed phases.
// Behavior spec: docs/spec/application/mirror-link.md (patterns: §scan-patterns).

import type { StatusView } from "@lib/motion-status";
import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import { NO_SHORT } from "@lib/mirror-refusal";
import { captureCommands, captureTelemetry } from "@lib/orchestrator/contracts";
import type { Point2d, Rect } from "core/Geometry";
import { DEFAULT_VERGENCE_TUNING } from "@lib/vergence/tuning";
import type { Eye, Pos } from "@lib/eyes";
import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import type { RingReadout } from "@lib/ring-code";
import { createDecoderEyeMerger, createDecoderEyePacker } from "@lib/decoder-transport";
import { DEFAULT_AUTO_VERGENCE_TIMEOUT_S } from "./vergence-timeout";
import type { PreviewCapture } from "@lib/capture-preview";
import type { ScanLimit } from "@lib/scan-limit";
import type { ScanResidual } from "./residual";
import type { LockFeedback } from "./optical-lock";
import type { ScanScope } from "./scan-program";
import type { CheckerReadout } from "@lib/checker-decoder";
import { createCheckerEyeMerger, createCheckerPacker } from "@lib/checker-transport";
import type { DecoderCellId, DecoderInspection, DecoderInspectionRequest } from "@lib/decoder-inspection";
import type { CheckerCollectionProgress } from "./checker-collections";
export const MAX_CHECKER_SAMPLES = 32;
export type CheckerCaptureOptions = { armed: boolean; count: number };
export const DEFAULT_CHECKER_CAPTURE: CheckerCaptureOptions = { armed: true, count: 16 };
export type ScanScopeTelemetry = ScanScope;

/** The applied scan, published exactly while the scan is ACTIVE (spec
 *  §lifecycle). `exposure_us`/`frame_rate` are what the cameras took;
 *  `mismatch_reason` names the camera check that failed.
 *
 *  MUST stay a `type` alias (telemetry values must be `Serializable`). */
export type ScanTelemetry = {
  mode: ScanMode;
  /** Ring: orbits per second (one frame every two orbits). */
  hz: number;
  /** Half-excursion (°) of the running program; Snake gives both axes in `zigzag`. */
  amp_deg: number;
  zigzag?: {
    period_us: number;
    row_count: number;
    row_duration_us: number;
    row_blank_us: number;
    flyback_blank_us: number;
    row_stride_us: number;
    batch_rows: number;
    batch_count: number;
    ambient: boolean;
    amp_x_deg: number;
    amp_y_deg: number;
    row_phase: number;
    phase_rad: number;
  };
  /** Frame period, including unexposed motion. */
  period_us: number;
  /** Exposures per period, offsets from the phase anchor. */
  windows: { t_offset_us: number; pulse_us: number }[];
  /** The place, top to bottom, of the rows each window exposes. */
  batches: number[];
  /** What the planner drew: a row, a row and its turn, and the peaks as parts of the mirror's limits. */
  drawn: { row_us: number; pitch_us: number; limit_use: { acceleration: number; slew: number; voltage: number } };
  /** Exposed share of the period. */
  valid_fraction: number;
  /** The planner's minimum-time turns drew the sweeps. */
  fastest: boolean;
  residual: ScanResidual;
  /** The mirror limit that shortens, loosens or shrinks the scan; null while none does. */
  limited_by: ScanLimit | null;
  exposure_mode: "TriggerWidth" | "Timed";
  exposure_us: { L: number; R: number };
  frame_rate: { L: number; R: number };
  mismatch: boolean;
  mismatch_reason: string | null;
};

/** A program leaving the mirror's range, and the profile keys whose edit
 *  caused it. The previous program keeps running. */
/** `fault`: the planner fault name; `detail`: a readable reason when the host knows one. */
export type ScanRefusal = { fault: string; keys: string[]; detail?: string };

/** Scan pattern family (spec §scan-patterns). */
export type ScanMode = "ellipse" | "sawtooth" | "zigzag";
export type RingViewMode = "off" | "polar" | "binary" | "segments";
export type DecoderKind = "pixels" | "checker";
export type DecoderEyeOptions = { enabled: boolean; kind?: DecoderKind; algorithm?: LinearDecoderAlgorithm; view: RingViewMode };
/** Where an eye has the target, in px of the wide picture, and how well it matches there. */
export type VergencePlace = { x: number; y: number; score: number };
export type ScanGains = Record<ScanMode, number | null>;
export type EyeDisplayProfile = {
  preview_gain: number | null;
  scan_gains: ScanGains;
  output_invert: boolean;
  rectify: boolean;
};
export type EyeDisplayPatch = Partial<Omit<EyeDisplayProfile, "scan_gains">> & { scan_gains?: Partial<ScanGains> };
export const DEFAULT_EYE_DISPLAY_PROFILE: EyeDisplayProfile = {
  preview_gain: null,
  scan_gains: { ellipse: null, sawtooth: null, zigzag: null },
  output_invert: false,
  rectify: true,
};
const DEFAULT_ZIGZAG_TIMING = {
  zigzag_rows: 8,
  zigzag_row_duration_us: 14_000,
  zigzag_row_blank_us: 2_000,
  zigzag_flyback_blank_us: 32_000,
};
/** Zigzag timing is in microseconds, amplitudes are angular half-excursions
 *  in degrees, and fine phase is in radians over one row. */
export const DEFAULT_ZIGZAG_PROFILE = {
  ...DEFAULT_ZIGZAG_TIMING,
  zigzag_period_us: DEFAULT_ZIGZAG_TIMING.zigzag_rows *
    (DEFAULT_ZIGZAG_TIMING.zigzag_row_duration_us + DEFAULT_ZIGZAG_TIMING.zigzag_row_blank_us) +
    DEFAULT_ZIGZAG_TIMING.zigzag_flyback_blank_us,
  zigzag_batch_rows: 0,
  zigzag_ambient: true,
  zigzag_amp_x: 0.5,
  zigzag_amp_y: 0.5,
  zigzag_row_phase: 0,
  zigzag_phase: 0,
};
/** Complete independently editable scan settings for one eye. Gains remain shared per pattern. */
export type ScanProfile = typeof DEFAULT_ZIGZAG_PROFILE & {
  scan_mode: ScanMode;
  scan_hz: number;
  scan_phase: number;
  scan_axis_deg: number;
  scan_amp: number;
  scan_ratio: number;
  /** Sawtooth: the exposure window as fractions of the sweep. */
  saw_window: ScanWindow;
  alternating: boolean;
};
export const DEFAULT_SCAN_PROFILE: ScanProfile = {
  ...DEFAULT_ZIGZAG_PROFILE,
  scan_mode: "ellipse", scan_hz: 50, scan_phase: 0, scan_axis_deg: 0,
  scan_amp: 0.5, scan_ratio: 1, saw_window: [0, 1], alternating: false,
};

/** The scan settings an accessory reads and writes; linked eyes both fly `L`. */
export type ScanConfig = { linked: boolean; L: ScanProfile; R: ScanProfile };
export type ScanConfigPatch = { linked?: boolean; L?: Partial<ScanProfile>; R?: Partial<ScanProfile> };
/** `flying: false`: the scan is stopped and starts with these settings. */
export type FlownConfig = ScanConfig & { flying: boolean };
type CapturedFrameRef = { seq: number; timestamp_ns: string };
export type ConnectorCapture = {
  /** The folder holding the images and their metadata. */
  path: string;
  /** The camera frames each image was made of. */
  frames: Record<"left" | "right" | "center", CapturedFrameRef[]>;
  /** What each eye flew, as in the `scan_eyes` telemetry. */
  scan: Record<"L" | "R", ScanTelemetry | null>;
};

/** A fraction-of-sweep exposure window `[start, end]`: `0 <= start < end <=
 *  WINDOW_MAX` with `end - start >= WINDOW_MIN` (scan.ts). */
export type ScanWindow = [number, number];

/** Exposure records of the running scan (spec §actuation). */
export type MotionTelemetry = {
  running: boolean;
  /** Exposure records this run by status. */
  exposures: { ok: number; late: number; missed: number; other: number };
  /** Last OK trigger minus its planned open (µs). */
  lateness_us: number;
  /** No OK exposure for ten periods while scanning, outside an edit. */
  stalled: boolean;
};

export const mirrorLink = defineContract({
  hardware: true,
  state: {
    /** Leased camera serials per role — the L/R views bind
     *  `scanPipes ?? rectifyPipes ?? camera/<serial>/convert` (spec §views).
     *  Set on acquire. */
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    /** The advertised center `undistort:<serial>` pipe id while active — null
     *  when unadvertised (no calibration); the renderer falls back to the raw
     *  convert pipe. */
    undistortPipe: null as string | null,
    // Alignment parameters (spec §targeting).
    baseline: 200, // stereo baseline (mm)
    verge: 0, // verge slider (0 → ∞ distance)
    shift: 0, // vertical toe shift (deg, SHIFT_RANGE_DEG = ±VSHIFT_LIMIT_DEG) — +s raises L, lowers R
    /** Compatibility alias for the currently applied preview/scan gain (dB,
     *  BOTH eyes). New controls edit preview_gain and scan_gains directly. */
    gain: null as number | null,
    /** Idle/targeting gain; independent of each scan pattern's gain. */
    preview_gain: null as number | null,
    scan_gains: { ellipse: null, sawtooth: null, zigzag: null } as ScanGains,
    display_synced: true as boolean,
    display_profiles: {
      L: structuredClone(DEFAULT_EYE_DISPLAY_PROFILE),
      R: structuredClone(DEFAULT_EYE_DISPLAY_PROFILE),
    },
    /** Frames averaged into one capture shot (spec §capture). 1 = a single
     *  revolution, which is what a ring frame is. */
    cap_stack: 1,
    checker_capture: {
      L: { ...DEFAULT_CHECKER_CAPTURE },
      R: { ...DEFAULT_CHECKER_CAPTURE },
    },
    decoder_eyes: {
      L: { enabled: false, kind: "pixels", algorithm: "adaptive", view: "off" },
      R: { enabled: false, kind: "pixels", algorithm: "adaptive", view: "off" },
    } as { L: DecoderEyeOptions; R: DecoderEyeOptions },
    /** Which histogram stage the drawer shows (spec §ring-views). "off" stops
     *  the worker building strips at all. */
    ring_view: "off" as "off" | "polar" | "binary" | "segments",
    /** Auto-vergence ON/OFF (spec §targeting). Session-local intent, like the
     *  scan: the loop's nodes exist only while this is set. */
    auto_vergence: false as boolean,
    /** Duration of the NEXT drag-release automatic vergence run. Explicit
     *  manual engagement stays continuous. Seconds, persisted, 0.1..30. */
    auto_vergence_timeout_s: DEFAULT_AUTO_VERGENCE_TIMEOUT_S,
    /** The vergence loop's tuning — the SHARED surface (@lib/vergence/tuning),
     *  identical keys/defaults to Disparity Scope so the two drawers read the
     *  same. Written as a WHOLE object (the session client only emits
     *  `setState` from a top-level key's ref). */
    tuning: DEFAULT_VERGENCE_TUNING,
    // Scan parameters (spec §scan, §scan-patterns) — LIVE while active;
    // every edit is another scan program, never a stop.
    /** Motion frequency in Hz. Snake uses its own period. */
    scan_hz: 50,
    /** Linked controls by default. This flag only links edits; both eyes always run their own scan. Rejoining copies the last edited eye. */
    scan_synced: true as boolean,
    snake_lock: { L: false, R: false } as Record<"L" | "R", boolean>,
    scan_profiles: {
      L: structuredClone(DEFAULT_SCAN_PROFILE),
      R: structuredClone(DEFAULT_SCAN_PROFILE),
    } as { L: ScanProfile; R: ScanProfile },
    /** Ring, Snake and Sawtooth retain their internal profile identifiers. */
    scan_mode: "ellipse" as ScanMode,
    ...DEFAULT_ZIGZAG_PROFILE,
    alternating: false as boolean,
    /** Brightness inversion of the displayed fovea raster only. */
    output_invert: false as boolean,
    /** Schedule phase (rad, [0, 2π)): shifts the mirror and the exposures
     *  together against the run's phase reference. */
    scan_phase: 0,
    /** Ring axis direction, degrees from +x of the wide angular frame, (-180, 180]. */
    scan_axis_deg: 0,
    /** Semi-major half-length along the main axis (deg): the ellipse radius
     *  or half the sweep. Initialized from 90% of the smaller
     *  calibrated vertical FoV (full span rounded down, then halved); 0.5° fallback. */
    scan_amp: 0.5,
    /** Ring minor/major ratio, 0..1; 0 is a line along the axis. */
    scan_ratio: 1,
    /** Sawtooth: the exposure window as fractions of the sweep. */
    saw_window: [0, 1] as ScanWindow,
    /** Per-eye scan-specific pipe ids (raster stack, alternating difference)
     *  the views bind while the scan runs; null binds the rectify or raw pipe. */
    scanPipes: { L: null, R: null } as { L: string | null; R: string | null },
    /** Rectify the fovea views into the wide view's frame with the mirrors'
     *  NOMINAL (scan center) pose (spec §views). Default ON. */
    rectify: true as boolean,
    /** The per-eye rectified (homography undistort) pipe ids while `rectify`
     *  is on, the triple leased and calibrated; null otherwise — the views
     *  and the ring reader then bind the raw convert pipes (spec §views). */
    rectifyPipes: { L: null, R: null } as {
      L: string | null;
      R: string | null;
    },
  },
  telemetry: {
    ready: false as boolean, // calibrated triple leased + conversions loaded
    target: { x: 0, y: 0 } as Point2d, // the aimed (steer) point, wide px — the scan center unless a vergence pan holds (`scan_center_px`)
    target_angle: { x: 0, y: 0 } as Point2d, // ...and in radians (angular)
    /** The commanded pose: the mirrors' idle pose, and while scanning the
     *  scan path's CENTER — the PosView crosshair stays put instead of flickering at
     *  the telemetry throttle (spec §views). */
    volt: { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } } as { L: Pos; R: Pos },
    /** The scan PATH asked for in VOLT space, one polyline per eye
     *  (`SCAN_PATH_SAMPLES` points; the renderer closes the ellipse, draws the
     *  sawtooth as an open segment) — the PosViews draw the path itself.
     *  Empty uncalibrated; republished on every geometry change, never per
     *  tick (spec §views). */
    scan_path: { L: [], R: [] } as { L: Pos[]; R: Pos[] },
    /** The same path projected into WIDE px for the center view overlay;
     *  empty uncalibrated. `scan_path_closed` says whether to close it (an
     *  ellipse with ratio > 0) — published WITH the path so the renderer never
     *  pairs an old path with a new rule. */
    scan_path_px: [] as Point2d[],
    scan_path_closed: false as boolean,
    /** Snake's outer row endpoints projected into each mirror pad and the wide view. */
    scan_zone: { L: null, R: null } as Record<"L" | "R", Pos[] | null>,
    scan_zone_px: null as Point2d[] | null,
    /** The running path where it is not the one asked for (drawn smaller, or
     *  kept after a refused edit): volts per eye, and the left eye's in wide
     *  px. Closed onto its first point where it is a loop. */
    scan_flown: { L: null, R: null } as Record<"L" | "R", Pos[] | null>,
    scan_flown_px: null as Point2d[] | null,
    /** The EXPOSED portions of the path in wide px, one polyline per marker
     *  window (drawn emphasized; the rest of the path dim). */
    scan_window_px: [] as Point2d[][],
    /** The path's CENTER in wide px — `A0 + pan` projected, the same center
     *  the scan uses (it differs from `target` while the
     *  vergence loop holds a pan). {0,0} uncalibrated. */
    scan_center_px: { x: 0, y: 0 } as Point2d,
    scan_amp_default: 0.5,
    scan_zigzag_amp_default: [0.5, 0.5] as [number, number],
    scan_zigzag_amp_default_eyes: { L: [0.5, 0.5], R: [0.5, 0.5] } as Record<"L" | "R", [number, number]>,
    scan_zigzag_amp_max: [2, 2] as [number, number],
    /** Slider cap: at least twice either calibrated vertical FoV, rounded up
     *  to whole degrees, retaining legacy 2° and remembered manual overrides. Controller voltage limits still apply. */
    scan_amp_max: 2,
    /** Maximum acquisition rate in the current camera configuration with a short exposure. */
    scan_max_hz: { L: null, R: null } as { L: number | null; R: number | null },
    // Per-eye wide-px projection of the offset-free CENTER pose (shift
    // included) — where each fovea is aimed; {0,0} uncalibrated (spec §views).
    L_PX: { x: 0, y: 0 } as Point2d,
    R_PX: { x: 0, y: 0 } as Point2d,
    /** The gain range BOTH foveas honor — the intersection of their
     *  `gain_range`s (spec §gain). `min === max === 0` until leased (or on a
     *  disjoint pair): the slider stays disabled. */
    gain_range: { min: 0, max: 0 } as { min: number; max: number },
    eye_gain_ranges: { L: { min: 0, max: 0 }, R: { min: 0, max: 0 } },
    /** Per-eye ring-code readout (spec §reader) — null until the reader has
     *  produced a result for that eye this session. A failure carries the
     *  reason plus the LAST successful read, so the decoded value stays on
     *  screen across dropped frames. */
    ring: { L: null, R: null } as {
      L: RingReadout | null;
      R: RingReadout | null;
    },
    checker: { L: null, R: null } as Record<"L" | "R", CheckerReadout | null>,
    decoder_inspection: { L: null, R: null } as Record<"L" | "R", number | null>,
    checker_collecting: { L: null, R: null } as Record<"L" | "R", CheckerCollectionProgress | null>,
    /** Applied scan timing — non-null exactly while ACTIVE (spec §lifecycle). */
    scan: null as ScanTelemetry | null,
    scan_eyes: { L: null, R: null } as { L: ScanTelemetry | null; R: ScanTelemetry | null },
    /** How far each idle eye stops short of its aim at the edge of its range, degrees; null: it reaches it. */
    short: { ...NO_SHORT },
    /** The last program each eye's planner refused; cleared by the next accepted one. */
    scan_refused: { L: null, R: null } as Record<"L" | "R", ScanRefusal | null>,
    /** Snake optical lock: the phase-anchor offset it holds, its drift estimate, and what its detector sees. */
    snake_feedback: { L: null, R: null } as Record<"L" | "R", LockFeedback | null>,
    scan_scope: { L: null, R: null } as { L: ScanScope | null; R: ScanScope | null },
    /** A search for the turns of a start or an edit has lasted a moment (spec §actuation). */
    scan_preparing: false as boolean,
    /** From the first live edit until the scan flies the settled one: its shape, window and residual are not final. */
    scan_settling: false as boolean,
    stream_faults: {} as StreamFaults,
    /** Why the last `startScan` was refused, or why a running scan was
     *  stopped under the operator (kind `stopped`). Latched until the next
     *  Start or Stop — never re-evaluated (spec §lifecycle). */
    scan_blocked: null as StatusView | null,
    /** The vergence loop's status: `off` / `tracking` / `paused: scanning` /
     *  `hold: match low score` / `hold: match stale` / `no calibration`. */
    vergence_status: "off" as string,
    /** The target looks the same in more than one place: the loop follows the nearest. */
    vergence_repeating: false as boolean,
    /** Why the last `startVergence` was refused; null while engaged or never
     *  refused — the `scan_blocked` shape (spec §targeting). */
    vergence_blocked: null as StatusView | null,
    /** The verge and shift (degrees) the running loop has reached; null while it is off and
     *  `state.verge` and `state.shift` hold (spec §targeting). */
    vergence_dof: null as { verge: number; shift: number } | null,
    /** The place each eye goes by in the newest pair, which the wide view draws while engaged;
     *  null where none counts (spec disparity-scope §control-law). */
    vergence_places: { L: null, R: null } as Record<Eye, VergencePlace | null>,
    perf: {
      motion: {
        running: false,
        exposures: { ok: 0, late: 0, missed: 0, other: 0 },
        lateness_us: 0,
        stalled: false,
      } as MotionTelemetry,
    },
    // Capture manifest telemetry (spec §capture); image data pulled via
    // `getCapturePreview`.
    ...captureTelemetry(),
    // Recording.
    recording_active: false as boolean,
    recordingStreams: {} as Record<
      string,
      { frames: number; dropped: number; fps: number; bytes: number }
    >,
  },
  // The only session frames: the per-eye ring debug strips (spec §ring-views);
  // every other view binds a native pipe directly.
  frames: ["ring-L", "ring-R"] as const,
  streams: {
    ring: { packer: createDecoderEyePacker, merger: createDecoderEyeMerger },
    checker: { packer: createCheckerPacker, merger: createCheckerEyeMerger },
  },
  commands: {
    inspectDecoder: cmd<{ requests: Partial<Record<"L" | "R", DecoderInspectionRequest>> }, Partial<Record<"L" | "R", number>>>(),
    getDecoderInspection: cmd<{ side: "L" | "R"; id: number }, DecoderInspection | null>(),
    saveDecoderInspection: cmd<{ side: "L" | "R"; id: number; path: string; selectedCell?: DecoderCellId | null }, string>(),
    setDecoderPsfVisible: cmd<{ visible: boolean }>(),
    setDecoderPsfFocus: cmd<{ side: "L" | "R"; selectedCell: DecoderCellId | null; requestId?: number }>(),
    setCheckerCapture: cmd<{ side: "L" | "R"; armed?: boolean; count?: number }>(),
    setDisplayLinked: cmd<{ linked: boolean; source: "L" | "R" }>(),
    patchDisplayProfile: cmd<{
      side: "L" | "R";
      patch: EyeDisplayPatch;
    }>(),
    setScanLinked: cmd<{ linked: boolean; source: "L" | "R" }>(),
    resetZigzagAmplitude: cmd<{ side: "L" | "R"; axis: 0 | 1 }>(),
    /** Move the scan CENTER to a wide-view pixel (spec §targeting). */
    steer: cmd<Point2d>(),
    /** Independently aim one eye in calibrated controller volts. A wide-view
     *  steer resets both manual eye adjustments. */
    steerEye: cmd<{ side: "L" | "R"; pos: Pos }>(),
    /** Finish a target drag: engage vergence only while idle and still leased. */
    finishSteer: cmd<void, boolean>(),
    /** Engage auto vergence — the fovea-into-wide template-match loop
     *  (spec §targeting). Resolves `false` when refused. */
    startVergence: cmd<void, boolean>(),
    /** Disengage (the mirrors hold the last integrated verge/shift). */
    stopVergence: cmd(),
    /** A Verge/Shift slider is under the pointer: the loop's own values are not shown, so it is
     *  not yanked mid-drag. With `false` the loop goes on from the values dragged to. */
    holdDof: cmd<boolean>(),
    /** Start the scan (stream each eye's program, arm the fovea triggers). Resolves
     *  `false` when refused, with the reason on `telemetry.scan_blocked`. */
    startScan: cmd<void, boolean>(),
    /** Stop the scan and restore the pre-scan camera timing. */
    stopScan: cmd<void, void>(),
    /** Read the scan settings of both eyes. */
    getConfig: cmd<void, ScanConfig>(),
    /** Change scan settings; resolves with the settings after limits, once a running scan flies them. */
    setConfig: cmd<ScanConfigPatch, FlownConfig>(),
    /** Save one shot made only of exposures that start after this call; `note` is stored verbatim. */
    capture: cmd<{ note?: string }, ConnectorCapture>(),
    /** Write a note into the running recording. */
    annotate: cmd<{ note: string }>(),
    // Shared capture mixin: `captureShot`/`getCapturePreview`/`saveCapture`/
    // `discardCapture` (spec §capture).
    ...captureCommands(),
    /** Hold the renderer's displayed frames without taking a new shot. */
    stagePreviewCapture: cmd<PreviewCapture, void>(),
    /** Start writing raw L/C/R streams to disk at `path`. */
    startRecording: cmd<{ path: string }, boolean>(),
    /** Stop the active recording. */
    stopRecording: cmd(),
  },
});

export type MirrorLinkContract = typeof mirrorLink;
