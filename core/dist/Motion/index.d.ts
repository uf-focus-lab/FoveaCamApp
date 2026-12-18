// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
declare module "core/Motion" {
  /** Path to the resolved native module injected by JS loader */
  export const __origin__: string;

  export type Vec2 = { x: number; y: number };
  export type Eye = "L" | "R" | "both";
  export type CameraName = "C" | "L" | "R";
  export type Profile = "baseline" | "lifted";
  /** Kernel refusals, the `code` of the Error thrown by follow, scan and visits. */
  export type PlannerFault = "Range" | "Slew" | "Accel" | "Shape" | "Join" | "Duration" | "Accuracy" | "Late";

  /** A 10-term cubic in x and y (terms x³ x²y xy² y³ x² xy y² x y 1) per output axis. */
  export interface Cubic2 {
    x: number[];
    y: number[];
  }
  /** Angle (rad) to differential volts of one eye; "identity" or null treats angles as volts. */
  export type EyeModel = { a2v: Cubic2; v2a: Cubic2; drift?: Vec2 } | "identity" | null;
  export interface Geometry {
    baselineMm?: number;
    shiftRad?: number;
  }
  /** A measured value and its uncertainty; a number stands for value = min = max. */
  export type Bounded = number | { value: number; min?: number; max?: number };

  /** Calibration::Mirror axis (lib/Protocol/Calibration.h), field for field. */
  export interface MirrorAxis {
    resonanceHz: Bounded;
    q: Bounded;
    gainRadPerVolt: Bounded;
    delayUs: Bounded;
    tiltLimitRad: number;
  }

  /** Calibration::MirrorFilter. Settings in Hz; `profileHz` is [baseline, lifted], 0 drives without the filter. */
  export interface MirrorFilter {
    model: "none" | "bessel5";
    measuredHz: number;
    profileHz: [number, number];
    cornerPerSetting?: number;
  }

  /** Calibration::Mirror, field for field. */
  export interface MirrorRecord {
    x: MirrorAxis;
    y: MirrorAxis;
    filter: MirrorFilter;
    voltageLimit: number;
    slewVoltsPerMs: number;
  }

  /**
   * The mirror model, one Calibration::Mirror record per eye, planned as the
   * controller runs it: baseline at the 120 Hz filter; lifted at the lower
   * of the two records' lifted settings (at most 5000 Hz), with each lane's
   * range and slew lowered to its record's `voltageLimit` and `slewVoltsPerMs`.
   */
  export interface MirrorModel {
    records: [MirrorRecord, MirrorRecord];
    /** Shortest blend in periods of the slowest resonance. Default 0. */
    blendPeriods?: number;
  }

  export interface Calibration {
    eyeModels?: [EyeModel, EyeModel] | null;
    geometry?: Geometry | null;
    limits?: Limits | null;
    /** Without it the plant is ideal: the command is the mirror path, `lagUs` behind. */
    mirror?: MirrorModel | null;
    /** Only without a mirror model. */
    lagUs?: number;
    id?: string;
  }

  /** Caps in d units; each is clamped to the controller's baseline limit. */
  export interface Limits {
    rangeD?: number;
    slewDPerMs?: number;
    accelDPerMs2?: number;
    joinDPerMs?: number;
  }

  /**
   * What an eye looks at. `angles` for one eye is that eye's own angle; for
   * "both" it is a wide-frame direction fixated at `distanceMm` (default
   * parallel), or a pair [left, right] of own angles. `volts` may be a pair too.
   */
  export type Target =
    | { volts: Vec2 | [Vec2, Vec2] }
    | { angles: Vec2 | [Vec2, Vec2]; distanceMm?: number }
    | { track: number };

  export interface Track {
    /** rad, wide frame, at `atNs`. */
    direction: Vec2;
    /** rad/s */
    velocity?: Vec2;
    distanceMm?: number;
    /** Host time (Aravis steadyNowNs domain) of `direction`. */
    atNs: bigint | number;
    maxAgeUs?: number;
  }

  export type Shape =
    | { kind: "ring"; periodUs: number; ampRad: number; ratio?: number; axisRad?: number; invert?: boolean }
    | { kind: "line"; ampRad: number; sweepUs: number; turnUs?: number; axisRad?: number }
    | {
        kind: "snake" | "raster";
        rows: number;
        rowUs: number;
        blankUs: number;
        flybackUs: number;
        ampXRad: number;
        ampYRad: number;
        rampUs?: number;
      };

  export interface ScanProgram {
    shape: Shape;
    /** Angles or a track; default the origin. */
    center?: Exclude<Target, { volts: unknown }>;
    /** Snake/raster only: replaces blankUs/flybackUs/rampUs with minimum-time turns at the lane's limits; `periodUs` keeps that period by lengthening the rows. */
    fastest?: boolean | { periodUs: number };
  }

  export interface Visit {
    /** Reported back as `visitId`; default the list index. */
    id?: number;
    eye?: Eye;
    target: { volts: Vec2 } | { angles: Vec2; distanceMm?: number } | { track: number };
    shape?: Shape;
    phaseAnchorNs?: bigint | number;
    settleUs?: number;
    /** Exposure length; 0 visits without a trigger. */
    dwellUs?: number;
    /** Default: the cameras of the visiting eyes. */
    cameras?: CameraName[];
  }

  export type ExposeRequest =
    | { cameras: CameraName[]; pulseUs: number; afterSettleUs?: number }
    | { cameras: CameraName[]; pulseUs: number; atNs: bigint | number };

  export type ExposureStatus = "Ok" | "Late" | "Timeout" | "Cancelled" | "Disabled" | "Overlap" | string;

  export interface ExposureSegment {
    seq: number;
    /** Controller µs at the segment start. */
    tUs: bigint;
    durationUs: number;
    /** Control points in d units. */
    p0: Vec2;
    p1: Vec2;
    p2: Vec2;
    p3: Vec2;
  }

  export interface ExposureEye {
    riseUs: bigint;
    fallUs: bigint;
    riseNs: bigint | null;
    fallNs: bigint | null;
    seqAtRise: number;
    seqAtFall: number;
    /** d written at the strobe edges. */
    atRise: Vec2;
    atFall: Vec2;
    /** Commanded path from one mirror lag before opening to closing. */
    segments: ExposureSegment[];
    /** Intended mirror path in d over the window, every 200 µs of controller time, one sample past each end. */
    mirror: (Vec2 & { tUs: bigint })[];
    /** Mirror behind command on a constant-velocity path, µs per d axis. */
    lagUs: Vec2;
    intended: { angles: Vec2; volts: Vec2 } | null;
    /** IDs returned by setTrack for the track updates that shaped this exposure. */
    trackUpdates: number[];
  }

  export interface ExposureRecord {
    /** Controller trigger ID; 0 when refused before it reached the controller. */
    id: number;
    frameId: number;
    status: ExposureStatus;
    cameras: CameraName[];
    origin: "visit" | "request";
    visitId: number | null;
    requestId: number | null;
    triggerUs: bigint;
    releaseUs: bigint;
    triggerNs: bigint | null;
    releaseNs: bigint | null;
    plannedOpenUs: bigint;
    pulseUs: number;
    maxLateWriteUs: number;
    calibrationId: string;
    /** The profile the exposure was planned in. */
    profile: Profile;
    /** Measured against predicted mirror response; not filled yet. */
    modelCheck: null;
    left: ExposureEye | null;
    right: ExposureEye | null;
  }

  export interface MotionFault {
    source: "controller" | "planner";
    /** Controller kinds: underrun, lateSplice, refusedWrite, lateTick, guard, storeRecord, txDropped.
     *  Planner kinds: plan, refused, halt, triggers, disarm, closed, hostStale.
     *  A plan fault carries the PlannerFault name in `detail`. */
    kind: string;
    lane: "L" | "R" | null;
    count: number;
    atUs: bigint;
    atNs: bigint;
    seq: number;
    value: number;
    detail: string;
  }

  export interface EyePose {
    /** d units. */
    d: Vec2;
    volts: Vec2;
    /** d/µs */
    rate: Vec2;
    /** Past the last sent segment: the lane holds its end pose. */
    held: boolean;
    /** Where the planner intends the mirror to be at that time; null before any plan. */
    mirror: { d: Vec2; volts: Vec2; rate: Vec2 } | null;
  }

  export interface Pose {
    controllerUs: number;
    left: EyePose | null;
    right: EyePose | null;
  }

  export interface WorkloadStreamStat {
    count: number;
    ratePerSec: number;
    maxIntervalMs: number;
  }

  export interface MotionProbe {
    /** The stream thread's meter, WorkloadSnapshot schema. */
    loop: {
      name: string;
      utilization: number;
      inputs: Record<string, WorkloadStreamStat>;
      outputs: Record<string, WorkloadStreamStat>;
      [key: string]: unknown;
    };
    clock: {
      samples: number;
      bins: number;
      driftPpm: number;
      residualUs: number;
      rttMinUs: number;
      refHostNs: bigint;
      refControllerUs: number;
    };
    lanes: {
      /**
       * `disabled`: a program waits for the controller to be enabled.
       * `faulted`: braked to rest on a planner fault; the program is retried
       * from rest with a doubling backoff, each failure reported again.
       */
      state: "idle" | "streaming" | "restarting" | "disabled" | "faulted";
      depthUs: number;
      /** Since the previous probe; null when the lane did not stream. */
      minDepthUs: number | null;
      playingSeq: number;
      tailSeq: number;
      free: number;
      inFlight: number;
      /** Mirror behind command on a constant-velocity path, µs per d axis. */
      lagUs: Vec2;
    }[];
    replans: number;
    lateRetries: number;
    underruns: number;
    restarts: number;
    faults: number;
    segmentPackets: number;
    segments: number;
    triggerPackets: number;
    statePackets: number;
    exposures: number;
    triggersQueued: number;
    /** A lane is streaming. */
    streaming: boolean;
    enabled: boolean;
    hostAlive: boolean;
    /** The profile the controller granted, as last seen. */
    profile: Profile;
    /** From stamping now to sending each replacement head, µs. Maxima since the previous probe. */
    planning: {
      count: number;
      lastUs: number;
      maxUs: number;
      meanUs: number;
      /** Minimum-time turns computed on the stream thread before the stamp. */
      prepareMaxUs: number;
      /** Splice lead in use: the configured lead, raised by Late refusals, plus the expected planning time. */
      leadUs: number;
    };
    /** Controller loop counters, maxima since the previous probe. */
    controller: {
      maxLoopGapUs: number;
      tickJitterUs: number;
      maxLateWriteUs: number;
      /** Lifted profile: peak modelled guard envelope use per lane [L, R], 1/1000 of the envelope; 0 in baseline. */
      envelopePeak: [number, number];
    };
  }

  export interface Options {
    /** How far ahead of now a replacement starts. Default 3000. */
    leadUs?: number;
    /** Buffer depth for tracked motion. Default 60000. */
    trackedDepthUs?: number;
    /** Buffer depth for periodic scans. Default 200000. */
    periodicDepthUs?: number;
  }

  /**
   * The motion stream of one controller. Every call hands off to a native
   * thread and returns at once; nothing runs per tick in JS.
   */
  export class Motion {
    private constructor();
    setCalibration(calibration: Calibration): void;
    /** The profile the controller granted (Device.enable reply); STATE reports it too. A change replans from rest. */
    setProfile(profile: Profile): void;
    /** Returns the update ID carried by exposure records. */
    setTrack(id: number, track: Track): number;
    dropTrack(id: number): void;
    /**
     * Continuous setpoint until replaced; ends a tour, whose queued visit
     * triggers past the replacement are dropped. A request the planner
     * refuses from the lane's current motion is reported through onFault
     * (kind "plan", `detail` the PlannerFault) and the previous motion goes on.
     */
    follow(eye: Eye, target: Target): void;
    /** Periodic until replaced, refused like follow. Throws an Error with a PlannerFault `code` when the planner refuses it from rest. */
    scan(eye: Eye, program: ScanProgram, options?: { phaseAnchorNs?: bigint | number }): void;
    /**
     * Ordered visits; a new list replaces the unplanned tail and its queued
     * triggers. Throws like scan for an undrawable shape; a tour the planner
     * refuses later is reported through onFault and both lanes come to rest.
     */
    visits(list: Visit[], options?: { repeat?: boolean }): void;
    /** One-off trigger; returns the request ID carried by its exposure record. */
    expose(request: ExposeRequest): number;
    /** Brakes both lanes, drops queued triggers and clears every program. */
    halt(): void;
    onExposure(cb: ((record: ExposureRecord) => void) | null): void;
    onFault(cb: ((fault: MotionFault) => void) | null): void;
    /** Commanded pose at a host time, from the sent path, and the intended mirror pose; null before the clock is known. */
    poseAt(hostNs: bigint | number): Pose | null;
    probe(): MotionProbe;
    /** Halts, stops the thread and leaves both lanes at rest. Idempotent. */
    close(): void;
    /** Test only: the stream thread sleeps once. */
    __stall(ms: number): void;
  }

  export function open(device: import("core/Controller").Device, options?: Options): Motion;
}
