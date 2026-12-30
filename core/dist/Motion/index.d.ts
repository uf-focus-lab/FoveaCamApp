// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import type { CoreObject, InPort, OutPort } from "../types";

declare module "core/Motion" {
  /** Path to the resolved native module injected by JS loader */
  export const __origin__: string;

  export type Vec2 = { x: number; y: number };
  export type Eye = "L" | "R" | "both";
  export type CameraName = "C" | "L" | "R";
  export type Profile = "baseline" | "lifted";
  /** How far short of its still target each eye is flown, command volts asked less flown per axis; zero inside the edge. */
  export type Shortfall = Record<"L" | "R", Vec2>;
  /** Kernel refusals, the `code` of the Error thrown by follow, scan and visits: "Range" for a path leaving the lane's range, "Shape" for a malformed one. What the caps cannot follow is flown as near as they allow and reported (ScanTiming, ExposureEye). "Slew" only where a lane without a mirror record never catches up with a shape; the rest name internal faults. */
  export type PlannerFault = "Range" | "Slew" | "Accel" | "Shape" | "Join" | "Duration" | "Accuracy" | "Late";

  /** A 10-term cubic in x and y (terms x³ x²y xy² y³ x² xy y² x y 1) per output axis. */
  export interface Cubic2 {
    x: number[];
    y: number[];
  }
  /** Angle (rad) to the fovea-to-wide homography: one row per element of the 3×3 (row-major), each the 6 terms x² xy y² x y 1. */
  export type HomographyMap = number[][];
  /**
   * Angle (rad) to differential volts of one eye; "identity" or null treats
   * angles as volts. With `a2h`, a linked pose port also gets the eye's
   * volts → homography chain (`v2a` plus `drift`, then `a2h`).
   */
  export type EyeModel = { a2v: Cubic2; v2a: Cubic2; drift?: Vec2; a2h?: HomographyMap } | "identity" | null;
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
    /** Whole volts a lifted command may pass `voltageLimit` by between holdable values, within the rails; default 0, off. */
    headroomVolts?: number;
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
    /** Without it the plant is the datasheet mirror (317 Hz, Q 13) behind the controller's driver filter. */
    mirror?: MirrorModel | null;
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
    /** How long the sample coasts at its velocity before it brakes to rest; a track with no later sample holds that rest, and visits on it fly there. */
    maxAgeUs?: number;
  }

  /** Amplitudes (`ampRad`, `ampXRad`, `ampYRad`) are in the center's own units: volts around a `volts` target, radians around angles, a direction or a track. */
  export type Shape =
    | {
        kind: "ring";
        periodUs: number;
        ampRad: number;
        ratio?: number;
        axisRad?: number;
        invert?: boolean;
        /** Cycles per period on x and y, integers 1..16; default [1, 1], an ellipse. [1, 2] is a figure eight. */
        cycles?: [number, number];
        /** Phase of y against x, rad; default 0. */
        phaseRad?: number;
      }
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
        /** Rotation of the row axis from x, rad. */
        axisRad?: number;
      };

  /** The payload of a "motion-exposure" port, native only: one camera's fired exposure in trusted host time, with the request's labels. */
  export interface ExposureEvent {
    camera: CameraName;
    openNs: bigint;
    closeNs: bigint;
    plannedOpenUs: bigint;
    pulseUs: number;
    requestId: number;
    occurrence: number;
    slot: number | null;
    program: number | null;
  }

  /** The payload of a "motion-pose" port, native only: read access to one eye's intended mirror pose at any host time. */
  export interface PoseView {
    readonly __poseView: never;
  }

  /** One period of a scan as the planner draws it; times from the period start. */
  export interface ScanTiming {
    periodUs: number;
    /** 0 for a ring. */
    rows: number;
    rowUs: number;
    /** Gap between rows, and after the last row before the period repeats (the flyback). */
    turnUs: number;
    backUs: number;
    /**
     * Per row, in mirror time: where the modelled mirror holds the row's line
     * within `toleranceD` (on a lane with a mirror record, across the record's
     * range of resonance and Q; without one, the datasheet mirror under the
     * uncompensated command, which holds for the rig's mirror only as far as
     * it matches the datasheet). The first row's may start before the period
     * (negative). A ring is one sweep over the period.
     */
    sweeps: { startUs: number; lengthUs: number }[];
    /** Sum of the sweeps over the period. */
    validFraction: number;
    /** The turns are the kernel's minimum-time turns at the lane's limits. */
    fastest: boolean;
    /** Size drawn as a part of the size asked for: below 1 where turns at the caps do not fit the period, or a ring is too fast for them. */
    reach: number;
    /** The tolerance the sweeps hold, d: the least from 3 d (half a fovea pixel) for a scan, 2 d for a visit, that keeps half of every row (a ring's whole period, a coded visit's code period), or the caller's. */
    toleranceD: number;
    /** The mirror's largest predicted departure from the rows' lines inside the sweeps, ringing included. */
    residualD: number;
    residualRad: number;
    /** The command's peaks over the period as parts of the lane's limits; 0 for a mirror not modelled. */
    limitUse: { acceleration: number; slew: number; voltage: number };
  }

  export interface ScanPhase {
    phaseAnchorNs?: bigint | number;
    /** The scan's new period: at the instant it is accepted it goes on as far through `toUs` as a scan of `fromUs` anchored at `phaseAnchorNs` is then. */
    carryPhase?: { fromUs: number; toUs: number };
  }

  /** Each requested eye's timing, null for the other's, and the anchor the scan flies from: the one asked for, or the one its phase was carried on to. */
  export interface ScanResult {
    left: ScanTiming | null;
    right: ScanTiming | null;
    phaseAnchorNs: bigint;
  }

  export interface ScanProgram {
    shape: Shape;
    /** Volts, angles or a track; default the origin. */
    center?: Target;
    /** Snake/raster only: replaces blankUs/flybackUs/rampUs with minimum-time turns at the lane's limits (with a mirror record, input-shaped against its resonance); `periodUs` keeps exactly that period by lengthening the rows; with `keepPitch` a row starts every rowUs + blankUs, as the emitter plays them, and only takes from its own blank. Turns that do not fit it settle less and ring more, down to bang-bang arcs at the caps; where those do not fit either, the shape shrinks about its centre (ScanTiming.reach). */
    fastest?: boolean | { periodUs: number; keepPitch?: boolean };
    /** With a kept `fastest` period: draws the shape on the rows and turns last found for its raster, at any centre, size or axis, where the caps allow, and searches for its own otherwise. For an edit in progress: the timing stays, the residual reports the rest. */
    keepTurns?: boolean;
    /** Distance from the drawn path, d, within which the sweeps are declared; default ScanTiming.toleranceD's rule. */
    sweepToleranceD?: number;
  }

  export interface Visit {
    /** Reported back as `visitId`; default the list index. */
    id?: number;
    eye?: Eye;
    target: { volts: Vec2 } | { angles: Vec2; distanceMm?: number } | { track: number };
    shape?: Shape;
    /** Fixes the shape's phase. Without it a periodic shape is entered at whatever phase lands soonest (a ring window then starts anywhere on the ring and lasts `dwellUs`), and a raster visit lands on its first row's start with its window on the declared sweep. */
    phaseAnchorNs?: bigint | number;
    /** Raster only: minimum-time turns as ScanProgram.fastest; the transfer into the row is a commanded turn landing on the row at sweep speed, so a one-row line visit has no flyback of its own. On a track the turns blend instead, within 85 % of the caps. */
    fastest?: boolean;
    /** Raster only: as ScanProgram.sweepToleranceD, for where the window opens. Default with `codePeriodUs`: the tightest tolerance whose sweep holds one code period, reported in the exposure records. */
    sweepToleranceD?: number;
    settleUs?: number;
    /** Exposure window; 0 visits without a trigger unless `pulseUs` is given. */
    dwellUs?: number;
    /** Default: the cameras of the visiting eyes. */
    cameras?: CameraName[];
    /** Pulse of L and R, one number for both; default the window. Each camera gets its own trigger (the longest opens first, the next 1 µs later); the window lasts the longest pulse or `dwellUs`. C pulses for the whole window. */
    pulseUs?: number | [left: number, right: number];
    /** The window opens on a code boundary `codeAnchorNs + k * codePeriodUs` (host ns; default anchor `phaseAnchorNs`), the first after the eyes have landed and settled and the cameras are past their readout. */
    codePeriodUs?: number;
    codeAnchorNs?: bigint | number;
    /** Longest wait for that boundary; past it the visit is skipped this round and reported with status "Skipped". Without it the visit waits for the boundary. Needs `codePeriodUs`. */
    deadlineUs?: number;
  }

  /** A repeating exposure: one trigger every `everyUs` (or at `rateHz`) from the first open until `count` have fired (default: until cancelled). It fires only while the lanes of its cameras have landed `afterSettleUs` before opening and stay on that path through the pulse; a slot that misses is skipped and does not count. `throughTransfers` waits for that path only to start, not at all beside another such request of its cameras: from then on it fires through the transfers from one scan to the next, `residualRad` measured from the path asked for, until a lane faults. `always` fires on every slot. `replaces` names requests of the same cameras it takes over from: their triggers not yet on the controller are dropped, and its own slots begin after the rest. */
  export interface Repeating {
    afterSettleUs?: number;
    count?: number;
    always?: boolean;
    throughTransfers?: boolean; replaces?: number[];
    /** Labels carried by the records and exposure events, e.g. a raster batch (`slot`) of one plan (`program`); a new phase anchor is a new program. */
    slot?: number;
    program?: number;
  }

  /** A single exposure opens at `atNs` (host ns); a repeating one without it starts at the first slot it can take. */
  export type ExposeRequest = { cameras: CameraName[]; pulseUs: number } & (
    | { atNs: bigint | number; slot?: number; program?: number }
    | ({ atNs?: bigint | number; everyUs: number } & Repeating)
    | ({ atNs?: bigint | number; rateHz: number } & Repeating)
  );

  export type ExposureStatus = "Ok" | "Late" | "Short" | "OffPath" | "Timeout" | "Cancelled" | "Disabled" | "Overlap" | "Skipped" | "Unpaced" | "Unrecorded" | string;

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
    /** This camera's pulse. */
    pulseUs: number;
    riseUs: bigint;
    fallUs: bigint;
    riseNs: bigint | null;
    fallNs: bigint | null;
    seqAtRise: number;
    seqAtFall: number;
    /** Command written at the strobe edges, d. */
    atRise: Vec2;
    atFall: Vec2;
    /** Commanded path, the drive the controller plays, from one mirror lag before opening to closing. */
    segments: ExposureSegment[];
    /**
     * Modelled mirror path in d over the window, every 200 µs of controller
     * time, one sample past each end: a plant's response to the command as
     * sent, in magnitude and phase. On a lane with a mirror record, the
     * record's: the intended path wherever the inverse holds it, and where
     * the command cannot (a flyback, a brake, a replacement) what the record
     * does instead. Without a record the command is uncompensated: the
     * datasheet mirror's (317 Hz,
     * Q 13, behind the driver filter); a shape's amplitude falls short of the
     * intended one by the gain of that response at its rate.
     */
    mirror: (Vec2 & { tUs: bigint })[];
    /** Mirror behind command on a constant-velocity path, µs per d axis. */
    lagUs: Vec2;
    /** The reference (target plus shape) at the window's middle, and the target alone there, the shape's centre, as angles. */
    intended: { angles: Vec2; volts: Vec2; center: Vec2 } | null;
    /** A raster visit's sweep tolerance, d, its window opened within: its `sweepToleranceD`, or without one the least whose sweep holds one code period, or half the row of an uncoded visit; null otherwise. */
    sweepToleranceD: number | null;
    /** A visit's size drawn as a part of the size asked for; 1 for a request. */
    reach: number;
    /** The modelled mirror's largest departure over the window from the path a visit was asked to draw, or for a request from its planned path, rad; null without a mirror record or strobe. */
    residualRad: number | null;
    /** IDs returned by setTrack for the track update each target was drawn on; none lands inside a visit's window. */
    trackUpdates: number[];
    /** On a track: its direction (rad) as predicted at the window's middle, the centre the shape was drawn around, and the age of the sample that prediction came from, µs. `shiftRad`: for a sample moved inward because its path or shape would leave the range, where it was measured less where it was drawn, at the window's middle (rad; the scan is off the target's centre by this); null for a sample drawn as measured. Null otherwise. */
    track: { direction: Vec2; ageUs: number; shiftRad: Vec2 | null } | null;
  }

  export interface VisitsOptions {
    repeat?: boolean;
    /** The gap from the eyes closing one window to the next opening, µs; 0 or absent: auto. A gap shorter than the transfer opens the window while the mirror is still on its way. */
    jumpUs?: number;
    /** Auto gaps are this share (0–1, default 1) of the gap that lands and settles: 0 opens each window as the one before closes. Below 0.1 a strip's turns ring as at 0.1; above, it scales the ringing they may leave. */
    quality?: number;
  }

  export interface ExposureRecord {
    /** Controller trigger ID; 0 when refused before it reached the controller. */
    id: number;
    frameId: number;
    status: ExposureStatus;
    /** Why a visit was skipped ("deadline"), a trigger went "Unpaced" ("readout"), "OffPath" (the guard clamped the command, or the lane was off its plan inside the window; how closely the mirror kept to its planned path is `residualRad`) or "Late"/"Short" (a strobe opened more than 250 µs after its trigger, or stayed open 250 µs less than its pulse); null otherwise. A skipped record never reached the controller: `plannedOpenUs` is the boundary it would have opened on. "Unpaced" is a Timeout of a trigger opening within 10 ms of its camera's previous close while setReadout gave that camera none: the camera was most likely still reading out. "Unrecorded" is a trigger the controller took whose record never arrived (its push lost on the wire), reported a second past its strobe deadline with reason "no record from the controller". */
    reason: string | null;
    cameras: CameraName[];
    origin: "visit" | "request";
    visitId: number | null;
    requestId: number | null;
    /** Slot of a repeating request: its open is the first open plus `occurrence` periods; 0 for one-off and visit triggers. */
    occurrence: number;
    /** The request's labels; a visit's index in its list and the list's generation. */
    slot: number | null;
    program: number | null;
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
    /** A visit's gap, µs from its eyes closing the window before to this one opening; null for a request. */
    jumpUs: number | null;
    /** What held a visit's window past the gap asked for: a camera's readout, a code boundary, a row's transfer or phase, a deadline's retry; null when nothing did, and for a request. */
    jumpBound: "readout" | "code" | "transfer" | "deadline" | null;
    /** A visit's predicted distortion: the farthest a mirror at the record's spread strays from the planned path in the window, rad; predicted every eighth round, null in the others and for a request. */
    strayRad: number | null;
    /** Measured against predicted mirror response; not filled yet. */
    modelCheck: null;
    left: ExposureEye | null;
    right: ExposureEye | null;
  }

  export interface MotionFault {
    source: "controller" | "planner";
    /** Controller kinds: underrun, lateSplice, guardClamped, lateTick, storeRecord, txDropped, refused.
     *  Planner kinds: plan, halt, triggers, disarm, closed, hostStale, plannerSilent, windowsMissed, lead, clockSettling, trackAhead, trackNotFinite.
     *  "plannerSilent" is told by the link when the mirrors brake 150 ms or more after the planner last served them; `value` is that silence, µs.
     *  A "trackAhead" fault is a track whose sample was stamped ahead of the host clock and refused, reported once
     *  until one is taken: `value` is how far ahead, ms, `seq` the track's ID.
     *  A "trackNotFinite" fault is one refused for a direction, velocity or distance that is no number, reported alike.
     *  A "lead" fault stops a tour that cannot be planned in time; `value` is the plan cost or service gap, µs.
     *  A "refused" fault is a segment packet the controller did not take; `value` is its status.
     *  A plan fault carries the PlannerFault name in `detail`. A "triggers" fault of value Late stands for
     *  the trigger chunks one replacement found already fired, reported once: `count` chunks, the first from trigger `seq`. */
    kind: string;
    lane: "L" | "R" | null;
    count: number;
    atUs: bigint;
    atNs: bigint;
    seq: number;
    value: number;
    detail: string;
    /** A refused visit list: the offending visit's index. */
    index: number | null;
    /** A plan fault of one lane: the revision of the program the lane keeps playing. */
    keptRevision: number | null;
  }

  export interface EyePose {
    /** d units. */
    d: Vec2;
    volts: Vec2;
    /** Own angle (rad) of `d` under the eye model, drift included; null for an identity eye. */
    angles: Vec2 | null;
    /** d/µs */
    rate: Vec2;
    /** Past the last sent segment: the lane holds its end pose. */
    held: boolean;
    /** The modelled mirror at that time, as ExposureEye.mirror: the record's response to the command with a mirror record, the datasheet mirror's without; null before any plan. */
    mirror: { d: Vec2; volts: Vec2; angles: Vec2 | null; rate: Vec2 } | null;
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
      /** The most the pair can be off. Nothing starts before it is below the lead and the trigger freeze. */
      errorUs: number;
      /** Something has waited for that for more than 500 ms. */
      settling: boolean;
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
      /** The accepted program; `revision` counts the programs the lane accepted, `timing` is the drawn scan's. */
      program: {
        kind: "idle" | "follow" | "scan" | "tour";
        revision: number;
        /** How a scan is sent: "streamed" segment by segment, "repeated" as laps of `lapSegments` the controller holds, or "too long" for it to hold a lap of. */
        laps: "streamed" | "repeated" | "too long";
        lapSegments: number;
        timing: ScanTiming | null;
        /** Largest |command| per axis along the segments planned for this revision so far, volts: what the drive is asked for. Without a mirror record it stays within the targets and shapes, transfer overshoot aside; with one, the plant inverse may exceed them. */
        commandPeakVolts: Vec2;
      };
      /** What the planner holds the lane to in the active profile: the protocol's, capped by the calibration's limits and the Mirror record's voltage limit (both profiles) and slew (lifted). `edgeVolts`: the farthest target on either axis the lane moves to as fast as to any other; a follow of a still target past it is flown there. */
      limits: { rangeVolts: number; slewVoltsPerMs: number; edgeVolts: number };
    }[];
    replans: number;
    lateRetries: number;
    /** Visits skipped past their deadline (status "Skipped" records). */
    skipped: number;
    /** Track samples at a position the lanes reach whose path or shape would have left a lane's range: moved back toward where the sample before them took the lanes, as far as the lanes take them (at their own velocity, or else still), or else held back, instead of refused. */
    trackShifts: number;
    /** Status "Unpaced" records. */
    unpaced: number;
    /** Status "Unrecorded" records. */
    unrecorded: number;
    /** Exposure records and events whose reader fell behind, dropped oldest first. */
    exposureRecordsDropped: number;
    /** Status "OffPath" records. */
    offPath: number;
    /** Status "Late" or "Short" records judged by their strobes. */
    strobeLate: number;
    underruns: number;
    /** Ticks the controller guard clamped, both lanes. */
    clamps: number;
    /** Lane restarts after a resync; one after a halt is not counted. */
    restarts: number;
    faults: number;
    segmentPackets: number;
    segments: number;
    triggerPackets: number;
    statePackets: number;
    exposures: number;
    triggersQueued: number;
    /** Live native links into the stream (linkTrack, linkSetpoint). */
    links: number;
    /** Repeating exposures still scheduling. */
    repeats: number;
    /** Windows of repeating exposures that opened before they were queued: the planner stalled past `triggerHorizonUs`. Each stall reports them as one "windowsMissed" fault. */
    windowsMissed: number;
    /** How far ahead the windows of repeating exposures are queued, µs; 0 without any. */
    triggerHorizonUs: number;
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
      /** Planning a replacement on copies of the lanes before accepting it (tours, scans, follows during a tour). */
      trialMaxUs: number;
      /** Splice lead in use: the configured lead, raised by Late refusals, plus the expected planning time. */
      leadUs: number;
      /** What a moving queue holds past the lead for a planner-loop stall and a late reply: 1.5× the `reserveUs` option, or 1.5× the longest recent gap between the loop's services plus `replyUs` when longer (both decaying), up to 150 ms. */
      reserveUs: number;
      /** The longest recent wait for a SEGMENTS reply, or for the STATE that tells what a lost one left queued (decaying): no top-up follows a head through it. */
      replyUs: number;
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

  export type Laps = "streamed" | "repeated";

  export interface Options {
    /** How far ahead of now a replacement starts. Default 3000. */
    leadUs?: number;
    /** Buffer depth for tracked motion. Default 60000. */
    trackedDepthUs?: number;
    /** Buffer depth for periodic scans. Default 200000. */
    periodicDepthUs?: number;
    /** How far ahead of now the laps of a settled scan are granted to the controller, by repeating the first: a scan goes on this long past the planner at most, then brakes. Default 1000000. */
    repeatedDepthUs?: number;
    /** Whether every lap of a settled scan is sent, or it is repeated by the controller. Default "streamed". */
    laps?: Laps;
    /** Planner-loop stall a moving queue survives at least; longer gaps seen lately raise it. The queue holds 1.5× it past the lead (probe `planning.reserveUs`), which ages the samples drawn. Default 60000. */
    reserveUs?: number;
  }

  /** One sample of a native `"motion-track"` OUT port: a target in the wide frame at trusted host time `atNs`. */
  export interface TrackSample {
    direction: Vec2;
    velocity: Vec2;
    distanceMm: number;
    atNs: bigint;
    maxAgeUs: number;
  }

  /** One sample of a native `"motion-setpoint"` OUT port. */
  export interface SetpointSample {
    kind: "volts" | "angles" | "direction";
    /** Per eye [L, R]; `direction` uses the first for both eyes. */
    value: [Vec2, Vec2];
    distanceMm: number;
    atNs: bigint;
  }

  /** A brick feeding a track: its `motion_out` port, or the port itself. */
  export type TrackSource = OutPort<TrackSample> | { readonly motion_out: OutPort<TrackSample> } | string;
  /** A brick feeding a setpoint: its `setpoint_out` port, the port itself, or a graph node by its ID. */
  export type SetpointSource = OutPort<SetpointSample> | { readonly setpoint_out: OutPort<SetpointSample> } | string;

  /**
   * The motion stream of one controller. Every call hands off to a native
   * thread and returns at once; nothing runs per tick in JS.
   */
  export class Motion {
    private constructor();
    setCalibration(calibration: Calibration): void;
    /** The profile the controller granted (Device.enable reply); STATE reports it too. A change replans from rest. */
    setProfile(profile: Profile): void;
    /** Returns the update ID carried by exposure records. A measurement whose position or coast (maxAgeUs, then the brake) leaves a following lane's range is refused through onFault (kind "plan", `detail` "Range", the visit `index` on a tour) and the previous measurement stays. */
    setTrack(id: number, track: Track): number;
    dropTrack(id: number): void;
    /**
     * Continuous setpoint until replaced; ends a tour, whose queued visit
     * triggers past the replacement are dropped. A still target past the edge
     * is flown at the edge (probe lanes[].limits.edgeVolts), and kept: another
     * range takes it to its own edge. Throws an Error with code "Range" and
     * the `lane` for a target that is not finite, or a track outside the
     * lane's range. A request the planner refuses from the lane's current
     * motion is reported through onFault (kind "plan", `detail` the
     * PlannerFault) and the accepted program, a tour included, goes on
     * untouched.
     *
     * After a stop of the planner's own (onFault kind "hostStale" or
     * "closed") a follow, scan or visits throws or rejects with `code`
     * "Superseded" until the onFault handler has run.
     */
    follow(eye: Eye, target: Target): void;
    /** Of the target each eye was last given, by follow or a linked setpoint, against the edge of now: another profile or calibration changes it without a command. Zero without a still target: on a track, a scan or visits, after a halt or a hold. */
    shortfall(): Shortfall;
    /** Periodic until replaced, refused like follow: rejects with an Error with a PlannerFault `code` and its `lane` for a shape leaving the range or a malformed one. Any other shape flies as near to what is asked as the lane's caps allow in the period asked. Returns the timing of each requested eye's period as planned now, with what is left of it (null for the other eye); probe() reports the one drawn.
     *  What prepareScan() found starts within the call; anything else is searched for off the calling thread, up to a second, and starts then. A newer scan, visits, follow, hold, halt or close of its eyes meanwhile drops it: it rejects with `code` "Superseded". An exposure waits for no search. */
    scan(eye: Eye, program: ScanProgram, options?: ScanPhase): Promise<ScanResult>;
    /** Finds, off the calling thread, what scan() with the same arguments draws; scan() then starts within the call, refusal included. False when it will refuse. */
    prepareScan(eye: Eye, program: ScanProgram, options?: ScanPhase): Promise<boolean>;
    /**
     * Ordered visits; a new list replaces the unplanned tail and its queued
     * triggers. Rejects and starts like scan, with the offending visit's `index`, for a
     * target or shape out of range or a malformed shape. The planner plans
     * one round of the list from the current motion before accepting it, and
     * finishes that before it tries the newest list sent meanwhile; a
     * list it refuses is reported through onFault with the visit's `index`,
     * and the accepted program (the previous tour) goes on untouched.
     */
    visits(list: Visit[], options?: VisitsOptions): Promise<void>;
    /** Finds, off the calling thread, what visits() with the same arguments draws; visits() then starts within the call, refusal included. False when it will refuse. */
    prepareVisits(list: Visit[], options?: VisitsOptions): Promise<boolean>;
    /** One-off or repeating trigger, scheduled on the stream thread; returns the request ID carried by its exposure records. */
    expose(request: ExposeRequest): number;
    /** Stops a request: its triggers not yet frozen on the controller (about lead + 1 ms ahead) are dropped without records. */
    cancelExposure(requestId: number): void;
    /**
     * Both eyes (default): the controller brakes both lanes, drops queued
     * triggers and every program. One eye: a planned brake of that lane alone,
     * dropping the triggers and repeating exposures of its camera (reported
     * Cancelled); the other lane keeps streaming. A tour moves both lanes, so
     * halting one eye ends it and the other eye comes to rest.
     */
    halt(eye?: Eye): void;
    /** `Options.laps` from the next lap on, on each lane: the queue goes on without a gap. Probe `program.laps` tells what a lane does. */
    setLaps(laps: Laps): void;
    /** Shortest time from each camera's close to its next open (default 0). A visit's window waits until its cameras are free, so one eye's readout overlaps the other eye's visit; a request opening inside it is refused with Overlap. */
    setReadout(readoutUs: Partial<Record<CameraName, number>>): void;
    /** A planned stop of each lane of `eye` on its intended mirror pose now: it streams on holding still and its triggers stay. */
    hold(eye: Eye): void;
    /**
     * Feeds track `id` from a native brick on the brick's link thread, with no
     * JS per sample; the same as setTrack for every sample. Returns the
     * idempotent unlink. Throws on a port of another tag. close() unlinks every
     * link; a brick that closes first ends its samples and leaves the link inert.
     */
    linkTrack(id: number, source: TrackSource): () => void;
    /** Feeds the follow setpoint of `eye` from a native brick or the graph node of that ID, like follow() per sample, dropping samples older than the last applied. A halt or a hold of the eye ends it for good. Unlinks like linkTrack. */
    linkSetpoint(eye: Eye, source: SetpointSource): () => void;
    /**
     * Sends an event for every exposure of `camera` that fired to a native
     * brick (the pipe ID of a raster-stack or alternating brick, or an IN port
     * of tag "motion-exposure") on the brick's link thread, with no JS per
     * exposure. Unlinks like linkTrack; either side may close first.
     */
    linkExposures(camera: CameraName, sink: string | InPort<ExposureEvent>): () => void;
    /**
     * Lets a native brick (the pipe ID of a homography undistort brick, or an
     * IN port of tag "motion-pose") read the intended mirror pose of `eye` at
     * each frame's own time, with the calibration's steering of that eye, on
     * the brick's thread with no JS per frame. Unlinks like linkTrack; either
     * side may close first, and the brick then passes frames through.
     */
    linkPose(eye: "L" | "R", sink: string | InPort<PoseView>): () => void;
    /** Sends every exposure record, in order, to an IN port of tag "motion-record" (a recorder's), with no JS per record. Unlinks like linkTrack. */
    linkRecords(sink: InPort<ExposureRecord>): () => void;
    onExposure(cb: ((record: ExposureRecord) => void) | null): void;
    onFault(cb: ((fault: MotionFault) => void) | null): void;
    /** Commanded pose at a host time, from the sent path, and the modelled mirror pose; null before the clock is known. */
    poseAt(hostNs: bigint | number): Pose | null;
    probe(): MotionProbe;
    /** Halts, stops the thread and leaves both lanes at rest. Idempotent. */
    close(): void;
    /** Test only: the stream thread sleeps `ms` between its inputs and its service, `times` times (default 1) `everyMs` apart. */
    __stall(ms: number, options?: { everyMs?: number; times?: number }): void;
  }

  export function open(device: import("core/Controller").Device, options?: Options): Motion;

  /** Test brick: a native thread emitting a track at `rateHz`, moving at `velocity` rad/s from `direction`. */
  export interface TestSource extends CoreObject<TestSource> {
    /** Samples emitted so far. */
    emitted(): number;
    /** Stops the thread and ends its links, as a brick closing does. */
    end(): void;
  }
  export function __testTrackSource(options: {
    rateHz: number;
    direction: Vec2;
    velocity?: Vec2;
    distanceMm?: number;
    maxAgeUs?: number;
    name?: string;
    /** The first `aheadFirst` samples are stamped `aheadMs` ahead of the host clock. */
    aheadMs?: number;
    aheadFirst?: number;
  }): TestSource & { readonly motion_out: OutPort<TrackSample> };
  /** Test brick: a native thread emitting volts, own angles or a direction at `rateHz`, moving at `velocity` units/s. */
  export function __testSetpointSource(
    options: { rateHz: number; velocity?: Vec2; distanceMm?: number; name?: string; aheadMs?: number; aheadFirst?: number } & (
      | { volts: Vec2 | [Vec2, Vec2] }
      | { angles: Vec2 | [Vec2, Vec2] }
      | { direction: Vec2 }
    ),
  ): (TestSource & {
    readonly setpoint_out: OutPort<SetpointSample>;
    /** Samples the stream refused, by PlannerFault. */
    refused(): Record<string, number>;
  }) | string;
  /** Test only: the native volts → homography chain of an eye model with `a2h`, 3×3 row-major; null without one. */
  export function __steeringHomography(eyeModel: EyeModel, volts: Vec2): number[] | null;
}
