// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import type { CoreObject, InPort, MirrorVolts, OutPort } from "../types";
import type { CameraCalibration, Mat } from "core/Vision";
import type { Point2d, Rect } from "core/Geometry";
import type { Camera } from "core/Aravis";

declare module "core/Tracker" {
  export class KCF extends CoreObject<KCF> {
    constructor();
    init(frame: Mat, roi: Rect): void;
    update(frame: Mat): Rect | null;
    updateAsync(frame: Mat): Promise<Rect | null>;
  }

  /** One KCF result off the tracker thread. */
  export interface TrackResult {
    found: boolean;
    /** Tracked box in frame pixels, or null when tracking is lost. On an
     *  OVERRIDDEN result: a box of the last armed size centered on the override
     *  point (or null if the tracker was never armed). */
    bbox: Rect | null;
    /** Bbox center in frame pixels (computed in native), or null when lost.
     *  On an overridden result this is the override point. */
    center: Point2d | null;
    /** True while the tracker is under a JS `override()` drag: KCF is NOT
     *  updated and `center` is the override point. Flows downstream (matcher →
     *  PID vergence) so each stage acts on the drag correspondingly. */
    overridden: boolean;
    /** Monotonic result counter (produced by the tracker thread). */
    seq: number;
    /** Source frame's camera-clock timestamp — correlate with recorder/pipe. */
    deviceTimestamp: bigint;
  }

  /** One stream's probed view (mirror of the native `Meter::StreamStat`). */
  export interface WorkloadStat {
    count: number;
    ratePerSec: number;
    maxIntervalMs: number;
  }

  /** Out-of-loop probe of the tracker thread's native `ThreadMeter` — same
   *  shape the pipe producer reports, so it splices into `perfSnapshot.workloads`. */
  export interface TrackerMeter {
    name: string;
    uptimeMs: number;
    utilization: number;
    busyMs: number;
    dropTotal: number;
    inputs: Record<string, WorkloadStat>;
    outputs: Record<string, WorkloadStat>;
  }

  /** KCF tracker running on its OWN free-running C++ thread: it
   *  consumes the LATEST frame off the camera's shared `Arv::Stream`
   *  (latest-wins, drop-stale) and runs full-frame KCF off the JS loop; results
   *  arrive via async iteration. `arm(roi)` (re-)inits KCF on the next frame. */
  export interface KcfTracker extends CoreObject<KcfTracker>, AsyncIterable<TrackResult> {
    arm(roi: Rect): void;
    /** Engage a drag override at `center` (wide-view point): the tracker stops
     *  updating KCF and emits `{found:true, overridden:true, center}` every
     *  frame until `releaseOverride()`. Atomic (applied on the next frame). */
    override(center: Point2d): void;
    /** Release the override: re-arm KCF at the last override center on the next
     *  frame (roi = last armed size, else a default), then resume normal
     *  (`overridden:false`) results. */
    releaseOverride(): void;
    /** Snapshot the native meter (safe from the orchestrator thread). */
    probe(): TrackerMeter;
    /** Test-only: add `ms` of artificial per-frame work (drives the drop path). */
    stall(ms: number): void;
    /** The tracker's typed track OUT port — runtime tag
     *  `"track"`. Pipe it into a matching in-port (e.g. the IMM brick's
     *  `measure_in`) to move results thread-to-thread natively; the returned
     *  link self-registers its profiler edge. Lazily created, cached. */
    readonly track_out: OutPort<TrackResult>;
  }

  /** Create a KCF tracker thread bound to `camera`'s shared stream.
   *  Optional `name` = the graph node id (becomes the meter/probe name;
   *  defaults to the legacy `"tracker:center"`). */
  export function createTracker(camera: Camera, name?: string): KcfTracker;

  /** Create a CHAINED KCF tracker on another brick's in-process OwnedFrame tap:
   *  `sourcePipeId` is a live convert or
   *  undistort pipe id, so the tracker tracks EXACTLY that brick's view (e.g.
   *  the undistorted C frame the disparity kernel sees). Input transport is
   *  latest-wins (track the freshest frame). Same object surface as
   *  `createTracker`. `name` = the graph node id / meter name (default
   *  `"<sourcePipeId>/kcf"`). Throws if no brick is attached to the pipe. */
  export function createChainedTracker(
    sourcePipeId: string,
    name?: string,
  ): KcfTracker;

  /** Create a higher-fps HYBRID tracker thread bound to `camera`'s shared
   *  stream — a DROP-IN replacement for {@link createTracker}. Engine =
   *  windowed NCC (matchTemplate CCOEFF_NORMED) + dual anchor/adaptive template
   *  + expanding-window ANCHOR re-detection; holds lock on mono needle/blob +
   *  low-texture scenes where GRAY-KCF collapses, and re-acquires after
   *  occlusion/fast motion (KCF is silent-forever-lost). Same object surface /
   *  {@link TrackResult} schema / meter schema as `createTracker`. Optional
   *  `name` = the graph node id (default `"tracker:center"`). */
  export function createHybridTracker(camera: Camera, name?: string): KcfTracker;

  /** Create a CHAINED HYBRID tracker on another brick's OwnedFrame tap — the
   *  hybrid twin of {@link createChainedTracker} (same object surface). `name` =
   *  the graph node id / meter name (default `"<sourcePipeId>/hybrid"`). Throws
   *  if no convert/undistort brick is attached to the pipe. */
  export function createChainedHybridTracker(
    sourcePipeId: string,
    name?: string,
  ): KcfTracker;

  export type ResolvedTrackingKernel = "kcf" | "strip";
  export type TrackingKernel = "auto" | ResolvedTrackingKernel;

  /** One target's verdict inside a `MultiTrackResult` batch. */
  export type MultiTrackTarget = {
    /** Opaque target id, as passed to `arm()` (multi-fovea slot ids). */
    id: string;
    /** Kernel selected for this target. */
    kernel: ResolvedTrackingKernel;
    /** Fitted strip axis in radians in the same pixel coordinates as the box. */
    stripAxisRad?: number;
    /** Fitted bright strip length in the same pixel coordinates as the box. */
    stripLengthPx?: number;
    /** This target's init/update cost on the shared thread (ms). */
    updateMs: number;
  } & (
    /** The tracked box is in calibrated undistorted pixels when created with
     *  `cal`, or raw pixels otherwise. Strip boxes have fractional centers. */
    | { ok: true; bbox: Rect }
    /** Lost this frame. The target stays armed until the app disarms it. */
    | { ok: false; bbox: null }
  );

  /** One per-frame batch off the multi-KCF thread: ALL armed targets tracked
   *  on the SAME frame (per-frame coherent). Emitted EVERY frame while ≥1
   *  target is armed. */
  export interface MultiTrackResult {
    /** Monotonic batch counter (produced by the tracker thread). */
    seq: number;
    /** Source frame timestamp in ns, matching recorder and pipe metadata.
     *  The camera's device-to-host offset is already applied when calibrated.
     *  An uncalibrated camera supplies its raw device timestamp. */
    deviceTimestamp: bigint;
    targets: MultiTrackTarget[];
  }

  /** Per-target block inside the multi-KCF `probe()` snapshot. */
  export type MultiTrackerTargetProbe = MultiTrackTarget & {
    /** Milliseconds since this target was (re-)armed. */
    ageMs: number;
  };

  /** Multi-KCF probe: the aggregate thread meter (name = the node id; busy =
   *  remap + Σ updates) + the per-target block. */
  export interface MultiTrackerMeter extends TrackerMeter {
    targets: MultiTrackerTargetProbe[];
    /** True when tracking runs on the UNDISTORTED frame (created with cal). */
    undistorted: boolean;
  }

  /** Up to eight targets share one native thread and timestamp. Calibrated
   *  strip tracking remaps only the search patches. KCF needs the full frame. */
  export interface MultiKcfTracker
    extends CoreObject<MultiKcfTracker>,
      AsyncIterable<MultiTrackResult> {
    [Symbol.asyncIterator](): AsyncIterator<MultiTrackResult, undefined> & {
      /** Close this subscription and settle its pending reads. */
      return(): Promise<IteratorReturnResult<undefined>>;
    };
    /** Defaults to KCF. Auto selects a kernel on the first frame after arm. */
    arm(id: string, roi: Rect, kernel?: TrackingKernel, fitStripAxis?: boolean): void;
    disarm(id: string): void;
    /** Snapshot the native meter + per-target status (out-of-loop safe). */
    probe(): MultiTrackerMeter;
    /** Test-only: add `ms` of artificial per-frame work (drives the drop path). */
    stall(ms: number): void;
  }

  /** Options for `createMultiTracker`. */
  export interface CreateMultiTrackerOptions {
    /** Plain persisted calibration JSON ⇒ track on the UNDISTORTED frame
     *  (fused remap; bboxes in undistorted coordinates — what multi-fovea's
     *  pose math expects). Omit for raw-frame tracking. */
    cal?: CameraCalibration | null;
    /** The graph node id (see `graph-contract` `nodeId.kcfMulti`) — becomes
     *  the meter/probe name. Defaults to the legacy-safe `"tracker:multi"`. */
    name?: string;
  }

  /** Create the multi-target KCF thread bound to `camera`'s shared stream —
   *  symmetric with `createTracker`. */
  export function createMultiTracker(
    camera: Camera,
    options?: CreateMultiTrackerOptions,
  ): MultiKcfTracker;

  // ---- IMM motion-predictor brick -------------

  /** One prediction off the native IMM brick (or the zero-coast value returned
   *  by {@link ImmPredictor.ingest}). Mirrors {@link TrackResult} plus the
   *  free-running coasting flag. */
  export interface ImmPrediction {
    /** True when a center is present (a found measurement / a coasting found
     *  emit); false on a predict-only miss. */
    found: boolean;
    /** True when the last measurement was an override (drag) — passthrough. */
    overridden: boolean;
    /** True for a free-running emit propagated BETWEEN measurements (coast > 0)
     *  or a coasted miss. False for the zero-coast `ingest` return. */
    coasting: boolean;
    /** Predicted target center (propagated by coast + delay), or null on a
     *  miss. */
    center: Point2d | null;
    /** Last measurement's bbox shifted by the same predicted delta (size
     *  preserved), or null. */
    bbox: Rect | null;
    /** Last measurement's result counter. */
    seq: number;
    /** Last measurement's device-clock timestamp. */
    deviceTimestamp: bigint;
    /** deviceTimestamp + Δ·1e9 — the device-clock time this prediction is FOR
     *  (informational). */
    propagatedToNs: bigint;
    /** HOST steady-clock ns of the measurement ingest this prediction is
     *  based on: the compose brick's staleness gate skips feed-forward when
     *  this is too old. 0 = unset (treated as
     *  stale by consumers). */
    measuredAtNs: bigint;
  }

  /** A tracker measurement pushed into the brick — the {@link TrackResult}
   *  shape (only the read fields are required). */
  export interface ImmMeasurement {
    found: boolean;
    overridden?: boolean;
    center: Point2d | null;
    bbox?: Rect | null;
    seq?: number;
    deviceTimestamp?: bigint;
  }

  /** Live-tunable brick params: the global prediction
   *  rate + the signed per-triple delay offset. */
  export interface ImmSetParams {
    /** Prediction emit rate (Hz) — clamped 60..1000 on the brick. */
    rateHz?: number;
    /** Signed delay compensation (ms) — the prediction OFFSET. */
    delayMs?: number;
  }

  /** Options for {@link createImmPredictor}. Tuning defaults match the TS
   *  reference `ImmPredictorConfig` (R=4, cvAccelPsd=400, caJerkPsd=5000,
   *  cpPosPsd=1, gate=30, maxGapMs=500). */
  export interface CreateImmPredictorOptions {
    /** Prediction emit rate (Hz), default 600, clamped 60..1000. */
    rateHz?: number;
    /** Signed delay offset (ms), default 0. */
    delayMs?: number;
    /** Graph node id / meter name (default `"imm"`). */
    name?: string;
    measurementVar?: number;
    cvAccelPsd?: number;
    caJerkPsd?: number;
    cpPosPsd?: number;
    gate?: number;
    maxGapMs?: number;
  }

  /**
   * The native IMM motion-predictor brick on its OWN free-running thread:
   * `ingest(result)` pushes a tracker measurement
   * at ~60 Hz (runs the IMM measurement cycle, returns the zero-coast
   * prediction); the async iterator emits high-rate coasting predictions
   * (default 600 Hz). `setParams` live-applies rate/delay changes. `probe()`
   * snapshots the thread meter (folds onto the profiler graph node).
   */
  export interface ImmPredictor
    extends CoreObject<ImmPredictor>,
      AsyncIterable<ImmPrediction> {
    /** Push one tracker measurement; returns the reference-equivalent
     *  (zero-coast) prediction. KEPT alongside the `measure_in` port for the
     *  conformance tests; production feeds the port. */
    ingest(measurement: ImmMeasurement): ImmPrediction;
    /** The most recent zero-coast ingest result (NAPI ingest OR the
     *  `measure_in` port — same path), or null before the first measurement.
     *  The piped-conformance observation point (test 42). */
    lastIngest(): ImmPrediction | null;
    /** TEST-ONLY (coast-cap conformance, test 42): the free-run prediction at
     *  `coastMs` after the last ingest — deterministic (no clock read). Null
     *  while cold. Past `maxGapMs` of coast the result degrades to the
     *  miss-coast shape (found=false, coasting=true) instead of
     *  extrapolating. */
    predictAfter(coastMs: number): ImmPrediction | null;
    /** Live rate/delay change. */
    setParams(params: ImmSetParams): void;
    /** Snapshot the native thread meter (out-of-loop safe). */
    probe(): TrackerMeter;
    /** The brick's typed measurement IN port — runtime
     *  tag `"track"`. The disparity-scope session pipes the tracker's
     *  `track_out` here (the JS measurement relay is gone). Lazily created,
     *  cached; the sink runs on the link's delivery thread. */
    readonly measure_in: InPort<TrackResult>;
    /** The brick's typed prediction OUT port —
     *  runtime tag `"prediction"`. Pipe it into the native compose brick's
     *  `pred_in`; the session's JS iterator consumption of predictions is
     *  retired (the iterator remains for tests/tooling). */
    readonly predict_out: OutPort<ImmPrediction>;
  }

  /** Create the native IMM predictor brick. The disparity-scope session creates
   *  one on tracking activation and feeds it every tracker result. */
  export function createImmPredictor(
    options?: CreateImmPredictorOptions,
  ): ImmPredictor;

  // ---- Native compose brick -----------------

  /** The ~60 Hz rebase linearization the SESSION pushes per pid step: the
   *  absolute pid volts, the measured target it acted on, and the per-eye
   *  2×2 pixel→volt Jacobian (row-major [dVx/dpx, dVx/dpy, dVy/dpx, dVy/dpy],
   *  the finite-difference of followVolts around pMeas — JS owns calibration).
   *  `feedForward: false` (drag override / lost-gate / no calibration) makes
   *  every tick hold the baseline (the `predVolts = null` semantics);
   *  pMeas/jL/jR may then be omitted. */
  export interface ComposeRebase {
    vPid: { l: { x: number; y: number }; r: { x: number; y: number } };
    pMeas?: { x: number; y: number };
    jL?: number[];
    jR?: number[];
    feedForward?: boolean;
  }

  /**
   * The NATIVE prediction compose brick (replaces the JS compose node;
   * `composeVolts` stays the JS conformance reference). Emits final volts
   * `V = V_pid + J·(p_pred − p_meas)` on every prediction tick off `pred_in`
   * AND the baseline floor on every `rebase`.
   * `volt_out` pipes into the controller's native
   * `pos_in`; the asyncIterator is the JS FALLBACK consumer (v1 firmware /
   * no controller — JS is then a genuine consumer).
   */
  export interface Compose extends CoreObject<Compose>, AsyncIterable<MirrorVolts> {
    rebase(params: ComposeRebase): void;
    /** Snapshot the brick's thread meter (inputs pred/rebase, output volt). */
    probe(): TrackerMeter;
    /** Typed prediction IN port — runtime tag `"prediction"`. */
    readonly pred_in: InPort<ImmPrediction>;
    /** Typed final-volts OUT port — runtime tag `"volts"`. */
    readonly volt_out: OutPort<MirrorVolts>;
  }

  /** Create the native compose brick. `initial` seeds the pre-rebase baseline
   *  (the parked pose). Guards (non-positive disables):
   *  - `staleAfterMs` — feed-forward staleness bound on the prediction's
   *    `measuredAtNs` (default 50 ms ≈ 3 periods at the slowest rate;
   *    sessions that know the live prediction rate should pass ~2–3 periods).
   *  - `maxDeltaV` — per-axis clamp on the composed |J·Δp| contribution
   *    (default 50 V; sessions that know the live `dv` should pass a
   *    fraction of it). */
  export function createComposeStream(options?: {
    name?: string;
    initial?: { l: { x: number; y: number }; r: { x: number; y: number } };
    staleAfterMs?: number;
    maxDeltaV?: number;
  }): Compose;

  /** TEST-ONLY (core/test/45): a push-driven prediction source with a
   *  `predict_out` port — drives the compose brick with exact synthetic
   *  predictions. */
  export function createTestPredictionSource(nodeId: string): {
    readonly predict_out: OutPort<ImmPrediction>;
    /** `ageMs`: stamp the result as measured that long AGO (drives the
     *  compose staleness gate); default 0 = fresh (now). */
    push(p: {
      found: boolean;
      center: { x: number; y: number } | null;
      seq?: number;
      ageMs?: number;
    }): void;
    release(): void;
  };
}
