// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Typed boundary for the mirror-link session — a calibrated L/C/R triple whose
// two fovea mirrors trace a fast periodic SCAN PATTERN (ellipse / line /
// triangle / sawtooth / zigzag) around a hand-aimed center, run on the MCU as an uploaded
// trajectory whose markers trigger the fovea exposures at exact phases.
// Behavior spec: docs/spec/application/mirror-link.md (patterns: §scan-patterns).

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import { captureCommands, captureTelemetry } from "@lib/orchestrator/contracts";
import type { Point2d, Rect } from "core/Geometry";
import { DEFAULT_VERGENCE_TUNING } from "@lib/vergence/tuning";
import type { Pos } from "@lib/controller-codec";
import type { Stat } from "@lib/orchestrator/contracts";
import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import type { RingReadout } from "@lib/ring-code";
import { createDecoderEyeMerger, createDecoderEyePacker } from "@lib/decoder-transport";
import { DEFAULT_AUTO_VERGENCE_TIMEOUT_S } from "./vergence-timeout";
import type { PreviewCapture } from "@lib/capture-preview";
import type { FourierScan } from "./periodic";
import type { PeriodicCompilation } from "./periodic";
import type { ScanScope } from "./independent-scan";
import type { CheckerReadout } from "@lib/checker-decoder";
import type { DecoderCellId, DecoderInspection, DecoderInspectionRequest } from "@lib/decoder-inspection";
import type { CheckerCollectionProgress } from "./checker-collections";
export const MAX_CHECKER_SAMPLES = 32;
export type CheckerCaptureOptions = { armed: boolean; count: number };
export const DEFAULT_CHECKER_CAPTURE: CheckerCaptureOptions = { armed: true, count: 16 };
export type ScanCompilation = PeriodicCompilation['metadata'] & (
  | { backend: 'uniform-lut' | 'timestamped-lut' }
  | { backend: 'cubic-bezier'; voltageLimit: number; dacBiasVolts: number; peakSlewVoltsPerMs: number }
);
export type ScanScopeTelemetry = ScanScope;

/** The applied scan timing, published exactly while the scan is ACTIVE (spec
 *  §lifecycle). `exposure_us`/`frame_rate` are the values the cameras actually
 *  took — `exposure_us` post-clamp (0 in TriggerWidth, where the pulse IS the
 *  exposure), `frame_rate` the camera's readback (never 0) — so a rig that
 *  can't reach `hz` is visible; `mismatch` / `mismatch_reason` name
 *  the feasibility check that failed (spec §exposure-windows, the reason table).
 *
 *  MUST stay a `type` alias, NOT an `interface` — a telemetry slot's value is
 *  constrained to `Serializable` (an index-signature type), which an interface
 *  does not satisfy implicitly. */
export type ScanTelemetry = {
  /** The pattern the trajectory was built from (spec §scan-patterns). */
  mode: ScanMode;
  /** Ring reports orbit frequency. Each frame spans two orbits. */
  hz: number;
  /** The amplitude (°) the RUNNING table was built for — held with the run's
   *  spec, so a failed restart leaves it at the value the MCU plays, not the
   *  edited `scan_amp` (spec §exposure-windows, telemetry). Zigzag uses its
   *  horizontal half-excursion here and gives both axes in `zigzag`. */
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
  /** Full frame period, including unexposed motion. */
  period_us: number;
  /** Trigger markers per period: 1 (ellipse, sawtooth) or 1–2 (triangle), in
   *  marker order, aligned with the pattern's exposure windows, as the RUNNING table carries them. Each window is `{ t_offset_us,
   *  pulse_us }` — the exposure starts at the offset and lasts the pulse
   *  (TriggerWidth exposure). */
  windows: { t_offset_us: number; pulse_us: number; sweep?: "rise" | "fall" }[];
  /** How the cameras take the window: `TriggerWidth` (the trigger pulse IS
   *  the exposure, the primary mode) or `Timed` (fallback on a model without
   *  TriggerWidth: exposure = the first window's pulse; unequal triangle
   *  windows then mismatch). */
  exposure_mode: "TriggerWidth" | "Timed";
  /** Per-eye applied values (post-clamp): the Timed exposure (0 in
   *  TriggerWidth mode), written for the running table's windows, and the
   *  camera's readback frame rate limit. */
  exposure_us: { L: number; R: number };
  frame_rate: { L: number; R: number };
  /** Set when the scan cannot run as asked — one of the spec's reason table
   *  (§exposure-windows): a Timed clamp, unequal triangle windows in Timed
   *  mode (every marker then carries marker 0's pulse), a Timed exposure
   *  overrunning the next trigger, a trigger rate above a camera's maximum
   *  frame rate, two exposures closer end-to-end than the sensor readout,
   *  triangle windows too close for reliable flipping, the controller clock
   *  calibration lapsing mid-scan. */
  mismatch: boolean;
  /** One sentence naming WHY `mismatch` is set; null when it is not. */
  mismatch_reason: string | null;
  /** Running host compilation, including numerical interpolation estimate and saturation. */
  compilation?: ScanCompilation;
};

/** Scan pattern family (spec §scan-patterns). */
export type ScanMode = "ellipse" | "triangle" | "sawtooth" | "zigzag";
export type RingViewMode = "off" | "polar" | "binary" | "segments";
export type DecoderKind = "pixels" | "checker";
export type DecoderEyeOptions = { enabled: boolean; kind?: DecoderKind; algorithm?: LinearDecoderAlgorithm; view: RingViewMode };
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
  scan_gains: { ellipse: null, triangle: null, sawtooth: null, zigzag: null },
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
const DEFAULT_SCAN_OPTIONS = {
  snake_control_delay_us: null as number | null,
  saw_control_delay_us: null as number | null,
  alternating: false,
};
export type ScanProfile = typeof DEFAULT_ZIGZAG_PROFILE & typeof DEFAULT_SCAN_OPTIONS & {
  /** Optional explicit periodic authoring; null retains the named preset. */
  scan_fourier?: FourierScan | null;
  scan_mode: ScanMode;
  scan_hz: number;
  scan_phase: number;
  scan_axis_deg: number;
  scan_amp: number;
  scan_ratio: number;
  scan_invert: boolean;
  scan_exposure_delay_us: number;
  scan_window: ScanWindow;
  /** Rising share of the full triangle cycle, 0..1; zero-time sweeps cannot expose. */
  tri_rise_share: number;
  tri_trigger_rise: boolean;
  tri_trigger_fall: boolean;
  tri_window_rise: ScanWindow;
  tri_window_fall: ScanWindow;
  tri_window_sync: boolean;
  /** Per-marker scheduling offsets, then shared exposure delay; sync copies rise to fall. */
  tri_exposure_delay_us?: [number, number];
  saw_window: ScanWindow;
};
export const DEFAULT_SCAN_PROFILE: ScanProfile = {
  ...DEFAULT_ZIGZAG_PROFILE,
  ...DEFAULT_SCAN_OPTIONS,
  scan_fourier: null,
  scan_mode: "ellipse", scan_hz: 50, scan_phase: 0, scan_axis_deg: 0,
  scan_amp: 0.5, scan_ratio: 1, scan_invert: false, scan_exposure_delay_us: 0,
  scan_window: [0, 0.95], tri_rise_share: 0.5, tri_trigger_rise: true, tri_trigger_fall: true, tri_window_rise: [0.05, 0.95],
  tri_window_fall: [0.05, 0.95], tri_window_sync: true, tri_exposure_delay_us: [0, 0], saw_window: [0.05, 0.95],
};

/** A fraction-of-slope exposure window `[start, end]`: `0 <= start < end <=
 *  WINDOW_MAX` (0.95, scan.ts) with `end - start >= WINDOW_MIN`. */
export type ScanWindow = [number, number];

/** Trajectory + flip bookkeeping while the scan runs (spec §actuation). */
export type TrajectoryTelemetry = {
  /** True while the MCU trajectory is RUNNING (the node owns the DAC). */
  running: boolean;
  /** Pushes seen this run by status. */
  pushes: { ok: number; timeout: number; busy: number; other: number };
  /** Last marker lateness vs its phase (µs; exact only for an explicit start). */
  lateness_us: number;
  /** Triangle mode: frames the flip bricks flipped / could not match to a
   *  marker, per eye (0 in ellipse mode). Accumulated across brick rebuilds
   *  within one run. */
  flipped: { L: number; R: number };
  unmatched: { L: number; R: number };
  /** Triangle mode: the matched frames' signed offset from the anchor edge
   *  they matched (frame stamp − edge, µs, mean over the probe window), per
   *  eye. Near 0 = the camera stamps the edge the anchor describes; a value
   *  near ±pulse means it stamps the other edge (the brick matches either);
   *  anything else is a clock-alignment problem. */
  skew_us: { L: number; R: number };
  /** The flip bricks' match tolerance this run (µs). */
  flip_tolerance_us: number;
  /** True while the scan is active and no OK push has arrived for two
   *  periods (`NO_OK_PERIODS`, the no-OK watchdog's condition) — re-evaluated
   *  at the telemetry throttle, false again on the next OK push and at run
   *  start. The status line turns amber on it (spec §views). */
  stalled: boolean;
};

/** Matched fovea footprint + confidence, lifted into wide-frame pixels — the
 *  disparity-scope `MatchInfo` shape (the loop is the same loop).
 *  A type alias, NOT an interface (telemetry values must be `Serializable`). */
export type MatchInfo = { rect: Rect; score: number };

export const mirrorLink = defineContract({
  state: {
    /** Leased camera serials per role — the L/R views bind
     *  `flipPipes ?? rectifyPipes ?? camera/<serial>/convert` (spec §views).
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
    scan_gains: { ellipse: null, triangle: null, sawtooth: null, zigzag: null } as ScanGains,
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
    /** Ring-reader node ON/OFF (spec §reader). Default OFF: the decoder is a
     *  worker thread over both fovea pipes, built only while this is set. */
    ring_reader: false as boolean,
    decoder_eyes: {
      L: { enabled: false, view: "off" },
      R: { enabled: false, view: "off" },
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
    // geometry replaces the table, phase/period edits restart its schedule.
    /** Motion frequency in Hz. Snake uses its own period. */
    scan_hz: 50,
    /** Advanced angular path authoring. Full period and vector harmonics override
     *  the preset geometry; scan_window covers one full period. null restores preset. */
    scan_fourier: null as FourierScan | null,
    /** Linked controls by default. This flag only links edits; both eyes always run their own trajectory. Rejoining copies the last edited eye. */
    scan_synced: true as boolean,
    snake_lock: { L: false, R: false } as Record<"L" | "R", boolean>,
    scan_profiles: {
      L: structuredClone(DEFAULT_SCAN_PROFILE),
      R: structuredClone(DEFAULT_SCAN_PROFILE),
    } as { L: ScanProfile; R: ScanProfile },
    /** Ring, Snake and Sawtooth retain their internal profile identifiers. */
    scan_mode: "ellipse" as ScanMode,
    ...DEFAULT_ZIGZAG_PROFILE,
    ...DEFAULT_SCAN_OPTIONS,
    /** Legacy inversion compatibility. Negates pattern offsets before
     *  steering and swaps the triangle flip assignment. */
    scan_invert: false as boolean,
    /** Brightness inversion of the displayed fovea raster only. */
    output_invert: false as boolean,
    /** Schedule phase (rad, [0, 2π)): delay the mirror and exposure triggers
     *  TOGETHER relative to this scan's phase-zero start reference. Live
     *  adjustment restarts the schedule while keeping camera timing armed. */
    scan_phase: 0,
    /** Exposure-only lag compensation in microseconds; mirror epoch stays fixed. */
    scan_exposure_delay_us: 0,
    /** Main-axis direction, degrees from +x of the wide angular frame
     *  (sawtooth: from +y, so zero sweeps top-to-bottom), (-180, 180]. Set by the axis compass. */
    scan_axis_deg: 0,
    /** Semi-major half-length along the main axis (deg): the ellipse radius
     *  or half the sweep. Initialized from 90% of the smaller
     *  calibrated vertical FoV (full span rounded down, then halved); 0.5° fallback. */
    scan_amp: 0.5,
    /** Ellipse minor/major ratio, 0..1. 0 collapses the ellipse to a linear
     *  sinusoidal scan along the main axis. Ignored by the triangle. */
    scan_ratio: 1,
    /** Ellipse: the exposure window as fractions of the period. One trigger
     *  per period at `start`, exposing for `end - start` of it. */
    scan_window: [0, 0.95] as ScanWindow,
    /** Rising share of the full triangle cycle, 0..1. Zero-time sweeps cannot expose. */
    tri_rise_share: 0.5,
    tri_trigger_rise: true as boolean,
    tri_trigger_fall: true as boolean,
    /** Exposure fractions of the actual rising sweep duration. */
    tri_window_rise: [0.05, 0.95] as ScanWindow,
    /** Triangle: exposure window on the FALLING sweep (+amp → −amp). Follows
     *  `tri_window_rise` while `tri_window_sync` is on. */
    tri_window_fall: [0.05, 0.95] as ScanWindow,
    /** Keep the falling window identical to the rising one. */
    tri_window_sync: true as boolean,
    tri_exposure_delay_us: [0, 0] as [number, number],
    /** Sawtooth: the ONE exposure window on the forward sweep (−amp → +amp),
     *  as fractions of that sweep (Tf). The 0.05 start gives the snap back
     *  time to settle. */
    saw_window: [0.05, 0.95] as ScanWindow,
    /** Triangle mode: the per-eye FLIP pipe ids the views and the ring reader
     *  must bind instead of the raw convert pipes while the scan runs — the
     *  falling-sweep frame arrives vertically flipped from them (spec
     *  §triangle-flip). Null = bind the raw convert pipe. */
    flipPipes: { L: null, R: null } as { L: string | null; R: string | null },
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
    /** The commanded scan PATH in VOLT space, one polyline per eye
     *  (`SCAN_PATH_SAMPLES` points; the renderer closes the ellipse, draws the
     *  triangle/line as an open segment) — the PosViews draw the path itself.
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
    /** The EXPOSED portions of the path in wide px, one polyline per marker
     *  window (drawn emphasized; the rest of the path dim). */
    scan_window_px: [] as Point2d[][],
    /** The path's CENTER in wide px — `A0 + pan` projected, the same center
     *  the trajectory uses (it differs from `target` while the
     *  vergence loop holds a pan). {0,0} uncalibrated. */
    scan_center_px: { x: 0, y: 0 } as Point2d,
    /** Half the rounded-down 90% span of the smaller calibrated vertical FoV. */
    scan_control_delay_us: 0,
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
    /** Scope time is full-cycle µs; x/y are commanded voltage minus the
     *  demanded-location settled neutral. Plot by periodically repeating points. */
    snake_feedback: { L: null, R: null } as Record<"L" | "R", {
      status: string; offsetUs: number; driftUs: number; cycle: number; cost: number | null;
    } | null>,
    scan_scope: { L: null, R: null } as { L: ScanScope | null; R: ScanScope | null },
    /** Human-readable reason the last `startScan` was refused (or why the
     *  override could not be applied), or why a running scan was stopped
     *  under the operator; null while active or never blocked. Latched until
     *  the next Start or Stop — never re-evaluated (spec §lifecycle). */
    scan_blocked: null as string | null,
    /** Which of the two `scan_blocked` is: `refused` (a Start that never
     *  ran) or `stopped` (a running scan aborted — run end, a failed restart
     *  / re-apply / flip rebuild, or the clock lapsed on a restart); null
     *  exactly when `scan_blocked` is (spec §lifecycle). */
    scan_blocked_kind: null as "refused" | "stopped" | null,
    /** The vergence loop's status: `off` / `tracking` / `paused: scanning` /
     *  `hold: match low score` / `hold: match stale` / `no calibration`. */
    vergence_status: "off" as string,
    /** Why the last `startVergence` was refused; null while engaged or never
     *  refused — the `scan_blocked` shape (spec §targeting). */
    vergence_blocked: null as string | null,
    /** Per-eye match footprint + confidence in ABSOLUTE wide px (spec
     *  §targeting) — the wide view draws their centers while engaged, so a
     *  `hold: match low score` shows WHAT was matched. */
    match_left: null as MatchInfo | null,
    match_right: null as MatchInfo | null,
    // Control-path latency — `c.actuate()` round-trip — and the pacer's own
    // tick interval: a stall on the orchestrator loop (an allocation, a
    // synchronous native call) shows up as a `tickGapMs.max` spike. The pacer
    // drives only the IDLE pose (the scan itself plays on the MCU, see
    // `trajectory`), so a stall there is a late re-aim, not a path artefact.
    perf: {
      actuateMs: { mean: 0, max: 0 } as Stat,
      tickGapMs: { mean: 0, max: 0 } as Stat,
      // The MCU trajectory run + the triangle flip bricks (spec §actuation).
      trajectory: {
        running: false,
        pushes: { ok: 0, timeout: 0, busy: 0, other: 0 },
        lateness_us: 0,
        flipped: { L: 0, R: 0 },
        unmatched: { L: 0, R: 0 },
        skew_us: { L: 0, R: 0 },
        flip_tolerance_us: 0,
        stalled: false,
      } as TrajectoryTelemetry,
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
  streams: { ring: { packer: createDecoderEyePacker, merger: createDecoderEyeMerger } },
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
    /** Validate and author an angular Fourier scan; null restores the named preset.
     *  Synced edits apply to both eyes. Shape phase remains in scan_phase. */
    setFourierScan: cmd<{ shape: FourierScan | null; side?: "L" | "R" }>(),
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
    /** A Verge/Shift slider is under the pointer: suspend the loop's write-back
     *  so a fully-controlled slider cannot be yanked mid-drag (spec §targeting).
     *  Released with `false`, which re-seeds both controllers from the final
     *  slider values. */
    holdDof: cmd<boolean>(),
    /** Start the scan (upload + run the pattern trajectory, arm the fovea
     *  triggers). Resolves
     *  `false` when refused, with the reason on `telemetry.scan_blocked`. */
    startScan: cmd<void, boolean>(),
    /** Stop the scan and restore the pre-scan camera timing. */
    stopScan: cmd<void, void>(),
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
