// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import type { CoreObject, InPort, OutPort } from "../types";
import type { CameraCalibration, Mat } from "core/Vision";
import type { Point2d, Rect } from "core/Geometry";
import type { Camera } from "core/Aravis";
import type { Mat } from "core/Vision";

declare module "core/Tracker" {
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

  /** What a `template-match` node shows. */
  export interface MatchResult {
    /** The needle's place in the haystack's own pixels. */
    rect: Rect;
    /** -1 to 1; 0 for a needle without texture. */
    score: number;
    /** Better than noise can score, and the scores fall off to the left and right of the place. */
    sharp: boolean;
    /** It fits as well above or below: only its x means anything. */
    tall: boolean;
    /** The corners of the other places it names, the best first. */
    rivals: (Point2d & { score: number; sharp: boolean; tall: boolean })[];
    /** The haystack's corner in its source frame. */
    origin: Point2d;
    /** Of the haystack frame. */
    seq: number;
    deviceTimestamp: number;
    /** With the param `heatmap`: the score of the needle centred at each haystack pixel, 255 for 1. */
    heatmap?: Mat<Uint8Array>;
  }

  /** What the eyes share: pan is the ray's correction (rad), `verge` the square root of
   *  baseline over distance, `v_shift` half the vertical angle between them (rad). */
  export interface Dof {
    panX: number;
    panY: number;
    verge: number;
    v_shift: number;
  }

  export type VergenceEye = {
    /** The place the eye goes by in the newest pair, from the target (wide px); null where none counts. */
    place: Point2d | null;
    /** So many places the loop could step on its match named, and so many have a partner in the other eye. */
    named: number;
    counted: number;
    /** Its commanded turn away from the target's ray, vergence included (rad). */
    turn: Point2d;
    /** From the newest step of 2 px or more to the first match that showed half of it (ms). */
    lagMs: number | null;
    /** Of `place` over the last second, one standard deviation (px): the noise of the match while the eyes are held. */
    spread: Point2d;
    /** So many of its pictures came, in so many matches: one for each wide picture. */
    pictures: number;
    matches: number;
  };

  /** What a `vergence` node shows with every pair of matches and every tracked frame. */
  export interface VergenceResult {
    /** The `n` of the last write it took. */
    set: number;
    dof: Dof;
    /** In the wide picture. */
    target: Point2d;
    /** What came of the newest pair. */
    verdict: "held" | "stepped" | "low score" | "confirming" | "ambiguous" | "stale" | "skewed" | "not following";
    /** It steps, and for a second neither moved nor erred by more than a fraction of a degree. */
    /** The newest pair is one the law steps on. */
    clear: boolean;
    settled: boolean;
    /** The target looks the same in more than one place. */
    repeating: boolean;
    /** Counts the pairs, stepped or held. */
    pairs: number;
    scores: { L: number; R: number };
    eyes: { L: VergenceEye; R: VergenceEye };
    /** Of the newest pair: how far each quantity is from where it should be (rad). */
    error?: Dof;
    track: {
      /** The run asked for, and whether its object was lost since. */
      follow: number;
      lost: boolean;
      tracking: boolean;
      bbox: Rect | null;
      /** Counts what the tracker brought, misses included. */
      results: number;
    };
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

  /** The handle of a running `kcf` or `hybrid` node (NCC with anchor and
   *  adaptive templates, which re-acquires after occlusion). The node, not the
   *  handle, owns the thread: an iteration ends when the node goes, and a node
   *  somebody iterates or links cannot be replaced. */
  export function tracker(id: string): KcfTracker;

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
    /** A new `"track"` OUT port carrying target `id`'s row of every batch as a
     *  {@link TrackResult} (`found` = `ok`, `center` = box center, the batch's
     *  `seq` and `deviceTimestamp`); nothing while `id` is not armed. Pipe it
     *  into an IMM brick's `measure_in`. A live link keeps the tracker running
     *  without a JS iterator and outlives `release()` of this object. */
    trackOut(id: string): OutPort<TrackResult>;
  }

  /** The handle of a running `multi-track` node. With the node's `cal`, boxes
   *  are in undistorted pixels. */
  export function multiTracker(id: string): MultiKcfTracker;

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
     *  based on; 0 = unset. */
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
    /** Pinhole of the measured frame for `motion_out`: direction = atan((p - c) / f) per axis (a negative f flips the axis); null stops it. */
    frame?: { fx: number; fy: number; cx: number; cy: number } | null;
    /** Added to every `motion_out` direction (rad); default zero. */
    offset?: { x: number; y: number };
    /** Vergence distance carried by `motion_out` samples; default parallel. */
    distanceMm?: number;
    /** Track lifetime carried by `motion_out` samples; default 200. */
    maxAgeMs?: number;
    /** Rejects a found measurement whose angular step from the last accepted
     *  one, in `frame` angles, is faster than this (rad/s): no update, no
     *  publish. Past `maxGapMs` the next measurement re-seeds the filter.
     *  Needs `frame`; null or unset disables the gate. */
    maxSpeedRadS?: number | null;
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
    /** A measurement more than this far from the previous one, forward or back, re-seeds the filter. */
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
     *  conformance tests; production feeds the port. A measurement the speed
     *  gate rejects returns the previous result. */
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
    /** `speedRejects`: measurements the speed gate rejected. */
    probe(): TrackerMeter & { speedRejects: number };
    /** The brick's typed measurement IN port — runtime
     *  tag `"track"`. The disparity-scope session pipes the tracker's
     *  `track_out` here (the JS measurement relay is gone). Lazily created,
     *  cached; the sink runs on the link's delivery thread. */
    readonly measure_in: InPort<TrackResult>;
    /** The brick's typed prediction OUT port — runtime tag `"prediction"`:
     *  the high-rate coasting predictions the async iterator also yields. */
    readonly predict_out: OutPort<ImmPrediction>;
    /** The filtered target as a motion track, one sample per found measurement at its frame time once `setParams({ frame })` is set; link it with `Motion.linkTrack`. */
    readonly motion_out: OutPort<import("core/Motion").TrackSample>;
  }

  /** Create the native IMM predictor brick. */
  export function createImmPredictor(
    options?: CreateImmPredictorOptions,
  ): ImmPredictor;
}
