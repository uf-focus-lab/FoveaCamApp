// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import type { CoreObject, Stream } from "../types";
import type { CameraCalibration, Mat } from "core/Vision";
import type { Rect } from "core/Geometry";
import type { ProbeSnapshot } from "core/Pipe";

declare module "core/Aravis" {
  /** Path to the resolved native module injected by JS loader */
  export const __origin__: string;

  interface Range {
    min: number;
    max: number;
  }

  type AutoMode = "Off" | "Once" | "Continuous";
  type AcquisitionMode = "Continuous" | "SingleFrame" | "MultiFrame";

  export class Camera extends CoreObject<Camera> {
    static list(): Promise<Array<Camera>>;

    // Device identification
    readonly physical_id: string;
    readonly device_id: string;
    readonly vendor: string;
    readonly model: string;
    readonly serial: string;

    // Pixel format control. Options are filtered to native-supported camera
    // readout formats that Frame.view("BGRA8") can preview.
    pixel_format: PixelFormat;
    readonly pixel_format_options: PixelFormat[];

    // Acquisition control
    acquisition_mode: AcquisitionMode;
    frame_count: number;
    readonly frame_count_range: Range;

    // Frame rate control
    frame_rate_enable: boolean;
    readonly frame_rate_available: boolean;
    frame_rate: number;
    readonly frame_rate_range: Range;

    // Trigger control
    readonly trigger_options: string[];
    /** Convenience: sets TriggerMode=On + TriggerSelector/TriggerSource in
     *  one call (`arv_camera_set_trigger`). `mode` is one of
     *  `trigger_options` (e.g. "FrameStart", or "Off" to disable). */
    setTrigger(mode: string): void;
    clearTriggers(): void;
    softwareTrigger(): void;
    /** Hardware-quiescence failsafe: `arv_camera_stop_acquisition`
     *  (AcquisitionStop + TLParamsLocked=0 in Aravis's canonical order).
     *  Safe on an idle camera. The main-process janitor uses this to stop a
     *  camera left streaming by a crashed orchestrator — a locked camera
     *  rejects every config write with USB3Vision access-denied. */
    stopAcquisition(): void;
    trigger_source: string;
    readonly trigger_source_options: string[];

    // Generic GenICam feature access — for anything without a dedicated
    // accessor above, e.g. configuring a strobe/line output as
    // ExposureActive for synced capture (LineSelector + LineMode +
    // LineSource).
    getFeature(name: string): string;
    /** Read an integer GenICam node (e.g. `Width`/`Height`) — `getFeature` uses
     *  `arv_camera_get_string` and throws on integer nodes. */
    getFeatureInt(name: string): number;
    setFeature(name: string, value: string): void;
    /** Write an integer GenICam node (`arv_camera_set_integer`). A Number
     *  must be a safe integer; a BigInt is passed through as int64. */
    setFeatureInt(name: string, value: number | bigint): void;
    /** Read a boolean GenICam node (e.g. `LineInverter`) — `getFeature` uses
     *  `arv_camera_get_string` and throws "Not a ArvGcString" on IBoolean. */
    getFeatureBool(name: string): boolean;
    /** Write a boolean GenICam node (`arv_camera_set_boolean`), e.g.
     *  `LineInverter` — `setFeature` goes through the string API and fails
     *  on IBoolean nodes. */
    setFeatureBool(name: string, value: boolean): void;
    executeFeature(name: string): void;

    // Exposure control
    readonly exposure_time_available: boolean;
    readonly exposure_auto_available: boolean;
    exposure: number;
    readonly exposure_range: Range;
    exposure_auto: AutoMode;
    /** SFNC ExposureMode ("Off" | "Timed" | "TriggerWidth" | "TriggerControlled"); null when unreadable. */
    getExposureMode(): string | null;
    /** `arv_camera_set_exposure_mode`: true when the camera took the mode,
     *  false when it refused it; THROWS on a string that is not an
     *  ExposureMode entry (Off / Timed / TriggerWidth / TriggerControlled). */
    setExposureMode(mode: string): boolean;

    // Gain control
    readonly gain_available: boolean;
    readonly gain_auto_available: boolean;
    selectGain(selector: string): boolean;
    readonly gain_options: string[];
    gain: number;
    readonly gain_range: Range;
    gain_auto: AutoMode;

    // Black level control
    readonly black_level_available: boolean;
    readonly black_level_auto_available: boolean;
    selectBlackLevel(selector: string): boolean;
    readonly black_level_options: string[];
    black_level: number;
    readonly black_level_range: Range;
    black_level_auto: AutoMode;

    // Frame acquisition
    grab(timeout?: number): Promise<Frame>;

    /**
     * MANUAL clock-recalibration trigger. The
     * calibration LIFECYCLE is native: the camera's OWNER THREAD runs the
     * initial TimestampLatch pass at device initialization and a drift
     * re-run every 30 s — this method is a thin synchronous nudge onto the
     * same guarded routine (per-DEVICE mutex: serializes against this
     * camera's own drift pass; initial passes additionally serialize
     * bus-wide on a global mutex). BLOCKS the calling thread for ~n GenICam
     * control roundtrips. On success the offset is atomically OWNER-APPLIED:
     * every subsequent frame's `deviceTimestamp` (JS frames, SHM slot
     * headers, native taps, KCF results) is already in the `steadyNowNs`
     * host domain. Throws when the camera lacks the latch features (the
     * on-demand retry for models whose init pass failed — they stay at
     * offset 0, raw device counter).
     */
    calibrateClock(n?: number): CameraClockCalibration;

    /**
     * The stored clock calibration + stability row for this camera, or null
     * until a calibration (owner-thread init/drift or manual) succeeds.
     * `ageNs` is computed at read time; `driftPpm` needs >= 2 runs in the
     * native ring (last 8 kept). All values in the `steadyNowNs` domain.
     */
    readonly clockCalibration: CameraClockStability | null;

    // Stream control
    /** Shared frame stream view — created LAZILY on first read (and cached):
     *  merely listing/opening cameras creates no native stream, and
     *  `release()` cascades to it (the stream would otherwise hold the device
     *  claim past release until GC). */
    readonly stream: Stream<Frame>;
  }

  export class Frame extends CoreObject<Frame> {
    readonly width: number;
    readonly height: number;
    /** Back-compat alias for `deviceTimestamp`. */
    readonly timestamp: bigint;
    /** Camera/device-clock timestamp from `arv_buffer_get_timestamp`. */
    readonly deviceTimestamp: bigint;
    /** Host system timestamp from `arv_buffer_get_system_timestamp`. */
    readonly systemTimestamp: bigint;
    /** Native-style alias for `deviceTimestamp`. */
    readonly device_timestamp: bigint;
    /** Native-style alias for `systemTimestamp`. */
    readonly system_timestamp: bigint;
    readonly raw: Mat;
    readonly raw_format: PixelFormat;
    view(): Promise<Mat>;
    view(
      format: PixelFormat8,
      buffer?: BufferLike | null,
    ): Promise<Mat<Uint8Array>>;
    view(
      format: PixelFormat16,
      buffer?: BufferLike | null,
    ): Promise<Mat<Uint16Array>>;
    save(path: string): void;
  }

  export type { Stream } from "../types";

  type PixelFormat8 =
    | "Mono8"
    | "RGB8"
    | "BGR8"
    | "RGBA8"
    | "BGRA8"
    | "BayerGR8"
    | "BayerRG8"
    | "BayerGB8"
    | "BayerBG8";

  type PixelFormat16 =
    "Mono16" | "BayerGR16" | "BayerRG16" | "BayerGB16" | "BayerBG16";

  /**
   * GenICam 12-bit packed wire formats. These appear only as a Frame's
   * `raw_format` (and as values selectable via `Camera.pixel_format`); the
   * native readout unpacks them into a 16-bit single-channel Mat. They are not
   * valid targets for `Frame.view()`.
   */
  type PixelFormat12p =
    "Mono12p" | "BayerGR12p" | "BayerRG12p" | "BayerGB12p" | "BayerBG12p";

  export type PixelFormat = PixelFormat8 | PixelFormat16 | PixelFormat12p;

  /** One clock-calibration result: `hostNs = rawDeviceNs +
   *  offsetNs`, everything in the `steadyNowNs` domain. `jitterNs` =
   *  p90 − min over the candidate offsets (the min-filter's confidence). */
  export interface CameraClockCalibration {
    offsetNs: bigint;
    jitterNs: bigint;
    samples: number;
    atNs: bigint;
  }

  /** The stability row: the most recent calibration + `ageNs` (steadyNowNs −
   *  atNs, at read time) and `driftPpm` ((Δoffset/Δat)×1e6 between the two
   *  most recent runs; null with fewer than 2). */
  export interface CameraClockStability extends CameraClockCalibration {
    ageNs: bigint;
    driftPpm: number | null;
  }

  /**
   * Bulk clock-stability read for the 1 Hz clocks poll: every camera with at
   * least one successful calibration → `{ [serial]: CameraClockStability }`.
   * Uncalibrated cameras (latch-unsupported, or init pass not run yet) are
   * absent. Cheap: one native map scan, no device I/O.
   */
  export function clockStabilityAll(): Record<string, CameraClockStability>;

  /** The clock-metrics PUSH row (`onClockMetrics`): the stability row plus
   *  the camera it belongs to. */
  export interface ClockMetricsRow extends CameraClockStability {
    serial: string;
  }

  /**
   * Arm (callback) / disarm (null) the clock-metrics PUSH channel: after
   * EVERY successful calibration — owner-thread init/drift or a manual
   * `calibrateClock` — the row is delivered to `cb` on the orchestrator
   * main thread via the native dispatcher. While disarmed the owner threads
   * skip the dispatch entirely (one lock-free atomic check — zero
   * cross-thread cost unobserved). Main-thread only; the slot disarms itself
   * at env teardown. ONE callback per process (last set wins).
   */
  export function onClockMetrics(cb: ((row: ClockMetricsRow) => void) | null): void;

  /**
   * Push one mirror/H sample into a HOMOGRAPHY undistort brick's native
   * history ring: `h` is the 3×3 matrix,
   * row-major, 9 doubles; `hostNs` its host-clock timestamp. Designed for the
   * ~1 kHz actuation loop (mutex-guarded native ring; no per-frame JS). The
   * undistort thread warps each frame with the entry nearest ≤ (linearly
   * interpolated) its `deviceTimestamp` — which is already OWNER-APPLIED
   * host time on a calibrated camera (the camera stamps its dt at Frame
   * creation). Returns false for an unknown pipe or a
   * non-homography variant.
   */
  export function pushHomography(
    pipeId: string,
    hostNs: bigint,
    h: Float64Array,
  ): boolean;

  export interface FlipPipeOptions {
    /** Match window in ns (a bigint >= 0 — a Number throws; inclusive,
     *  two-sided): a frame is matched to the anchor EDGE (`tStart` or `tEnd`)
     *  NEAREST its `deviceTimestamp` among those with
     *  `|deviceTimestamp − edge| <= toleranceNs`. */
    toleranceNs: bigint;
    /** Bounded anchor pool (drop-oldest); an integer, default 16, clamped to
     *  [1, 1024] (a non-integer throws). */
    anchorCap?: number;
    /** Graph node id the anchors come from (the controller's trajectory
     *  node): `Topology.report()` then lists it as the row's second input,
     *  port `anchor`. Omitted → no anchor edge. */
    anchorFrom?: string;
  }

  /** One trajectory-marker anchor pushed via `pushFlipAnchor`: the exposure's
   *  start (`tStart`, the marker push's `tExposure`) and end (`tEnd`, start +
   *  pulse), both OWNER-APPLIED trusted host-steady ns (bigints — a Number
   *  throws) in the same domain as a frame's `deviceTimestamp`; `tEnd >=
   *  tStart`. `flip`: a frame matched to this anchor is vertically flipped. */
  export interface FlipAnchor {
    tStart: bigint;
    tEnd: bigint;
    flip: boolean;
  }

  /** JSON-safe flip counters and the most recent measured skew. */
  export interface FlipProbeSnapshot extends ProbeSnapshot {
    /** Frames processed (flipped + passed through). */
    frames: number;
    /** Frames matched to a `flip: true` anchor (rows reversed). */
    flipped: number;
    /** Frames with NO anchor edge inside the tolerance — passed through
     *  unflipped. A frame processed before its anchor arrived counts here
     *  too, provided the tolerance stays below the edge gap between
     *  neighbouring markers (which the session guarantees: 0.45 × that gap);
     *  a wider window could match the neighbouring marker's edge instead. */
    unmatched: number;
    /** Live anchor pool size (pruned per frame; bounded by `anchorCap`). */
    anchorPoolSize: number;
    /** Anchors evicted by the `anchorCap` bound (drop-oldest) before use —
     *  climbs harmlessly while the brick is parked (no frames prune it). */
    anchorDrops: number;
    /** The configured match window, ns (a Number; exact below 2^53). */
    toleranceNs: number;
    /** Mean signed (frame stamp − matched edge), ns, over the frames matched
     *  since the last `flipProbe` (which resets the window). 0 when nothing matched. */
    matchedSkewNs: number;
  }

  export interface StereoParams {
    numDisparities?: number;
    blockSize?: number;
    minDisparity?: number;
    algorithm?: "sgbm" | "bm";
    mode?: "sgbm" | "3way" | "hh";
    matchScale?: 1 | 2 | 4;
    wls?: boolean;
    wlsLambda?: number;
    wlsSigma?: number;
  }

  export type ScaleParams =
    | { ratio: number }
    | { dwidth: number }
    | { dheight: number }
    | { dsize: { width: number; height: number } };


  export type UndistortPipeOptions =
    | { cal: CameraCalibration }
    | { homography: true; ringCapacity?: number; transparentBorder?: boolean };

  export interface HeatmapParams {
    min?: number;
    max?: number;
  }

  export interface CompositeParams {
    mode?: "anaglyph" | "difference";
    style?: "RB" | "RC" | "BR" | "CR";
  }

  export interface CompressOptions {
    /** zlib compression level, from 0 through 9, or -1 for the default. */
    level?: number;
  }

  type OneInput<P> = { inputs: readonly [string]; params: P };
  type TwoInputs<P> = { inputs: readonly [string, string]; params: P };

  export interface BrickOptions {
    convert: { camera: Camera };
    raw: { camera: unknown };
    raw12p: { camera: unknown };
    undistort: OneInput<UndistortPipeOptions>;
    fovea: OneInput<{ rect: Rect }>;
    scale: OneInput<ScaleParams>;
    flip: OneInput<FlipPipeOptions>;
    alternating: OneInput<{ periodNs: bigint }>;
    "raster-stack": OneInput<{ intervalsNs: bigint[]; pulseWidthsUs: number[]; ambient: boolean }>;
    stereo: TwoInputs<StereoParams>;
    heatmap: OneInput<HeatmapParams>;
    composite: TwoInputs<CompositeParams>;
    compress: { inputs: readonly [string]; params?: CompressOptions };
  }

  /** Attach a producer to an advertised pipe. Demand propagates to its inputs. */
  export function attachBrick<K extends keyof BrickOptions>(
    kind: K, pipeId: string, options: BrickOptions[K],
  ): boolean;

  export function setBrickParams(
    pipeId: string,
    params: { rect: Rect } | ScaleParams | StereoParams | HeatmapParams | CompositeParams,
  ): boolean;

  /** Detach the producer. Returns false if the id was already detached. */
  export function detachBrick(pipeId: string): boolean;

  export function pushFlipAnchor(pipeId: string, anchor: FlipAnchor): boolean;
  export function flipProbe(pipeId: string): FlipProbeSnapshot | null;
}
