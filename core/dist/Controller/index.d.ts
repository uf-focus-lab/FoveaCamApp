// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import type { BufferLike, CoreObject, InPort, MirrorVolts } from "../types";

declare module "core/Controller" {
  /** Path to the resolved native module injected by JS loader */
  export const __origin__: string;

  // Internally distinguishable objects that can be converted to buffer.
  const bufferAccessor: unique symbol;
  const factoryAccessor: unique symbol;
  const propNameAccessor: unique symbol;
  type PacketInstance<I, O = I> = Readonly<O> & {
    readonly [bufferAccessor]: ArrayBuffer;
  };

  type PacketFactory<I, O = I> = ((
    v: I | BufferLike,
  ) => PacketInstance<I, O>) & {
    readonly [propNameAccessor]: string;
    readonly [bufferAccessor]: null;
  };

  export type PoseArg = { left: AnalogChannels; right: AnalogChannels };
  export type CameraName = "C" | "L" | "R";
  export type CaptureArg = {
    cameras: CameraName[] | number;
    pulseUs: number;
    settleUs?: number;
  };
  export type CaptureDecoded = { cameras: CameraName[]; pulseUs: number; settleUs: number };
  export type CaptureAccepted = { queue_position: number };
  export type CaptureResult = {
    frame_id: number;
    t_trigger: bigint;
    t_exposure: bigint;
    left: AnalogChannels;
    right: AnalogChannels;
  };
  export type ControllerState = {
    enabled: boolean;
    owner: number;
    run: number;
    lastDisarm: number;
  };

  export type TrajectoryOp =
    | "BEGIN"
    | "BEGIN_UNIFORM"
    | "DATA_UNIFORM"
    | "DATA"
    | "MARK"
    | "COMMIT"
    | "TRIM"
    | "START"
    | "STOP"
    | "DELETE";
  /** Timestamped target, or one half of a cubic Bézier segment when BEGIN sets cubic. */
  export type TrajectorySampleArg = {
    t_offset: number;
    left: AnalogChannels;
    right: AnalogChannels;
  };
  /** CMD_TRAJECTORY SET (op-tagged, variable size). Every op is single-phase
   *  (ACK/REJ); the ACK echoes the op's fixed header (DATA: no samples). */
  export type TrajectoryArg =
    | {
        op: "BEGIN" | "BEGIN_UNIFORM";
        id: number; // 0..3
        sample_count: number; // >= 1, <= 4096 across all tables
        period: number; // µs, > 0
        /** Step/hold between samples instead of linear interpolation. */
        step?: boolean;
        /** Cubic Bézier playback. Only applicable to timestamped, non-step BEGIN. */
        cubic?: boolean;
        left_only?: boolean;
        right_only?: boolean;
        flags?: number;
      }
    | {
        op: "DATA";
        id: number;
        first_index: number;
        /** 1..12 samples (one COBS frame) — chunk larger tables. */
        samples: TrajectorySampleArg[];
      }
    | { op: "DATA_UNIFORM"; id: number; first_index: number; samples: {channels: AnalogChannels}[] }
    | {
        op: "MARK";
        id: number;
        marker: number; // 0..7
        t_offset?: number; // µs into the period, < period
        /** Omitted/empty = CLEAR this marker (unlike Frame's default). */
        cameras?: CameraName[] | number;
        pulse?: number; // trigger pulse width µs, > 0
      }
    | {
        op: "START";
        id: number;
        /** MCU µs of phase 0, cycle 0. Omitted/0n = now. */
        t_start?: bigint;
        /** Cycles to run; omitted/0 = forever. */
        cycles?: number;
      }
    | { op: "TRIM"; id: number; cycle: number; delay_ns: number }
    | { op: "COMMIT" | "STOP" | "DELETE"; id: number };
  export type TrajectoryDecoded = {
    op: TrajectoryOp;
    cycle?: number;
    delay_ns?: number;
    id: number;
    sample_count?: number;
    period?: number;
    flags?: number;
    step?: boolean;
    cubic?: boolean;
    left_only?: boolean;
    right_only?: boolean;
    first_index?: number;
    count?: number;
    samples?: (TrajectorySampleArg | {channels: AnalogChannels})[];
    marker?: number;
    t_offset?: number;
    cameras?: CameraName[];
    pulse?: number;
    t_start?: bigint;
    cycles?: number;
  };
  export type TrajectoryStatus =
    | "OK"
    | "STROBE_TIMEOUT"
    | "BUSY"
    | "CANCELLED"
    | "ENDED"
    | "UNKNOWN";
  /** SYN CMD_TRAJECTORY push (`Device.onPush(Protocol.Command.
   *  TrajectoryFrame, cb)`): one per marker firing, plus a run-level push
   *  (`marker: null`) with status ENDED (finite run done; cycle = cycles) or
   *  CANCELLED (system disabled). `result` is only meaningful for status OK
   *  (`frame_id` shared across captures);
   *  BUSY carries the missed marker's scheduled time in `result.t_trigger`. */
  export type TrajectoryFrame = {
    id: number;
    marker: number | null;
    cycle: number;
    status: TrajectoryStatus;
    result: CaptureResult;
  };

  /** Capture ACK resolves accepted. FIN resolves the returned promise. */
  export type TwoPhase<Completed, Accepted = Completed> = Promise<
    PacketInstance<Completed>
  > & {
    accepted: Promise<PacketInstance<Accepted>>;
  };

  export interface VisitStatus {
    run: number;
    active: number;
    queued: number;
    staged: number;
    finished: number;
    accepted: number;
    fault: number;
    nowUs: number;
    maxSamples: number;
    maxMarkers: number;
    maxDurationUs: number;
    events: number;
    pose: number[];
    closed: boolean;
    stopping: boolean;
  }

  export interface VisitEvent {
    kind: "started" | "finished" | "cancelled" | "fault" | "marker";
    run: number;
    visit: number;
    marker: number | null;
    atUs: number;
    status: number;
    frameId: number;
    triggerUs: number;
    triggerEndUs: number;
    edges: Partial<Record<"L" | "R", { riseUs: number; fallUs: number }>>;
    pose: number[];
    invalidReason?: string;
  }

  export const Protocol: {
    readonly Log: PacketFactory<String>;
    readonly RejectCode: Readonly<Record<
      "Malformed" | "Unknown" | "Disabled" | "Busy" | "Owned" | "Range" |
      "Late" | "Full" | "Timeout" | "Stale" | "Closed", number>>;
    readonly Limits: Readonly<Record<
      "LEASE_US" | "LPF_HZ" | "NEUTRAL_BIAS" | "COMMON_MODE_TOLERANCE" |
      "CAPTURE_QUEUE" | "STROBE_MARGIN_US" | "TABLES" | "TABLE_SAMPLES" |
      "TRIM_MAX_NS" | "TRIM_MIN_PERIOD_US" | "TRIM_SPAN_US" | "TRIM_CLEAR_US" |
      "UNIFORM_SAMPLES" | "CUBIC_SAMPLES" | "MARKERS" | "CHUNK_SAMPLES" | "UNIFORM_CHUNK_SAMPLES" |
      "VISIT_SAMPLES" | "VISIT_CHUNK_SAMPLES" | "VISIT_MAX_DURATION_US" |
      "VISIT_MAX_TOLERANCE_US" | "VISIT_CACHE_SAMPLES" | "VISIT_CACHE_SLOTS" |
      "MIRROR_LEAD_US" | "VISIT_TRIGGER_GAP_US", number>>;
    readonly Volt: {
      readonly encode: (volt: number) => number;
      readonly decode: (code: number) => number;
      readonly channels: (pos: { x: number; y: number }, bias: number, dv: number) => AnalogChannels;
    };
    readonly Visit: {
      readonly keyBytes: number;
      readonly sealBytes: number;
      control(op: number, run?: number, visit?: number, digest?: number): ArrayBuffer;
      begin(run: number, visit: number, predecessor: number, startUs: number, duration: number,
            tolerance: number, count: number, markers: number): ArrayBuffer;
      data(run: number, visit: number, first: number, rows: Uint32Array): ArrayBuffer;
      reuse(run: number, visit: number, source: number, digest: number): ArrayBuffer;
      mark(run: number, visit: number, index: number, cameras: number, offset: number, pulse: number): ArrayBuffer;
      digest(packets: ArrayBuffer[]): number;
      isEvent(packet: ArrayBuffer): boolean;
      parseEvent(packet: ArrayBuffer): VisitEvent;
      parseStatus(packet: ArrayBuffer, op: number): VisitStatus;
    };
    readonly System: {
      readonly Info: PacketFactory<String>;
      readonly Version: PacketFactory<FirmwareVersion> &
        Readonly<FirmwareVersion>;
      readonly Reset: PacketFactory<ResetType>;
      readonly Enable: PacketFactory<Boolean>;
      readonly State: PacketFactory<never, ControllerState>;
      readonly Timestamp: PacketFactory<BigInt>;
    };
    readonly Config: {
      readonly Log: PacketFactory<LogLevel>;
      readonly LPF: PacketFactory<Number>;
      readonly Bias: PacketFactory<Number>;
    };
    readonly Command: {
      readonly Pose: PacketFactory<PoseArg>;
      readonly Capture: PacketFactory<CaptureArg, CaptureDecoded>;
      readonly CaptureAccepted: PacketFactory<CaptureAccepted>;
      readonly CaptureResult: PacketFactory<CaptureResult>;
      readonly Trajectory: PacketFactory<TrajectoryArg, TrajectoryDecoded>;
      readonly Visit: ((packet: ArrayBuffer) => ArrayBuffer) & { readonly [propNameAccessor]: string };
      /** v2.2.0 SYN CMD_TRAJECTORY push decoder (buffer only) — pass to
       *  `Device.onPush`. */
      readonly TrajectoryFrame: PacketFactory<never, TrajectoryFrame>;
    };
  };

  export class Device {
    // Properties
    /** False after release() or once the link dropped (unplug, hangup). */
    readonly connected: boolean;
    /** Cumulative serial counters for the lifetime of this Device. */
    readonly stats: {
      txBytes: number;
      rxBytes: number;
      txPackets: number;
      rxPackets: number;
      // ---- Serial pressure (poll-on-read at the caller's stats cadence) ----
      /** Kernel tty output-queue depth (TIOCOUTQ) — where CDC-ACM NAK
       *  backpressure materializes. 0 when `outqSupported` is false. */
      outqBytes: number;
      outqHighWater: number;
      /** False when the platform/ioctl doesn't support the gauge (degraded,
       *  never failing). */
      outqSupported: boolean;
      /** EAGAIN / short-write events on the O_NONBLOCK fd — each a discrete
       *  overflow event. Short writes are framing-safe (the remainder is
       *  tailed and completes before any new frame starts). */
      txSoftFail: number;
      /** Requests awaiting their ACK/FIN right now. Requests are PIPELINED:
       *  any number may be in flight, matched to responses by seq (docs/spec/
       *  serial-protocol.md#pipelining). */
      inFlight: number;
      /** ACK-backed request bytes queued in the write seam behind a full
       *  kernel tty queue (drained by the rx thread on POLLOUT) — a burst
       *  past the kernel buffer queues instead of throwing. */
      txQueuedBytes: number;
      /** ACK round-trip rolling stats over the trailing window, from the
       *  existing two-phase request timing (+ the ~2 Hz probe ping).
       *  `baselineP50` = the connect-time baseline the governor's inflation
       *  gate compares against. */
      ackRttMs: { p50: number; p95: number; max: number; count: number; baselineP50: number };
      /** The active MirrorSink governor's mirror (state "off" = no governed
       *  sink attached / governor disabled). */
      governor: { effectiveRateHz: number; ceilingHz: number; state: "off" | "steady" | "seeking" | "backoff" };
    };

    set(
      fn: typeof Protocol.Command.Capture,
      arg: CaptureArg | BufferLike,
    ): TwoPhase<CaptureResult, CaptureAccepted>;
    set(
      fn: typeof Protocol.Command.Trajectory,
      arg: TrajectoryArg | BufferLike,
    ): Promise<PacketInstance<TrajectoryDecoded>>;
    set(fn: typeof Protocol.Command.Visit, arg: ArrayBuffer): Promise<ArrayBuffer>;

    get<I, O>(fn: PacketFactory<I, O>): Promise<PacketInstance<I, O>>;
    set<T>(
      fn: PacketFactory<T>,
      arg: T | BufferLike,
    ): Promise<PacketInstance<T>>;

    /**
     * Sequence == 0 fire-and-forget: the firmware performs the SET but sends
     * no ACK/FIN/REJ at
     * all — no promise, no pending-map entry. Intended for high-rate
     * pose updates (CMD_POSE, multi-kHz); written at
     * once, never behind an unanswered request. Latest-wins under
     * backpressure: a frame that cannot start on a full kernel queue is
     * dropped (counted in txSoftFail) and throws synchronously, like any
     * transport/encode failure.
     */
    fireAndForget<T>(fn: PacketFactory<T>, arg: T | BufferLike): void;

    /**
     * v2.2.0: subscribe to the MCU's unsolicited SYN pushes for `fn`'s
     * property — each push payload is decoded with `fn` and handed to `cb`
     * on the JS thread. One callback per property (a later call replaces
     * it); `null` unsubscribes. LOG pushes stay native (not subscribable).
     */
    onPush(
      fn: typeof Protocol.Command.TrajectoryFrame,
      cb: ((frame: PacketInstance<never, TrajectoryFrame>) => void) | null,
    ): void;
    onPush(fn: typeof Protocol.System.State, cb: ((state: ControllerState) => void) | null): void;
    onPush(fn: typeof Protocol.Command.Visit, cb: ((packet: ArrayBuffer) => void) | null): void;

    /** `cb(reason)` runs once on the JS thread if the link drops under us
     *  (unplug, hangup, read error); every pending request has already been
     *  rejected. Never fires after release(). `null` unsubscribes. */
    onClosed(cb: ((reason: string) => void) | null): void;

    /** TEST-ONLY (core/test/46): deterministic pressure scripting — force
     *  the outq gauge (`outq`, <0 restores the real ioctl), inject synthetic
     *  ACK-RTT samples, bump the soft-fail counter. */
    __testPressure(p: { outq?: number; rttMs?: number; rttCount?: number; softFail?: number }): void;

    /** Reads and verifies the exact firmware version. */
    verifyVersion(): Promise<FirmwareVersion>;
    release(): void;
    // Construction
    constructor(
      port: string,
      baudrate?: number, // default 115200
    );
  }

  export type FirmwareVersion = {
    major: number;
    minor: number;
    patch: number;
  };
  export type ResetType = "REBOOT" | "MEMS";
  export type LogLevel = "OFF" | "ERR" | "WARN" | "INFO" | "VERB";
  export type AnalogChannels = [number, number, number, number];
  // ---- Native mirror position sink ----------

  /** One native-history sample: the PREDICTED volts (DAC round-trip —
   *  predictVolts parity) at a host-steady-ns stamp. */
  export interface MirrorHistorySample {
    tNs: bigint;
    left: { x: number; y: number };
    right: { x: number; y: number };
  }

  /** `historyAt` result — the JS `mirrorAt` shape (mirror-history.ts), so the
   *  homography feeder's injectable `history` seam is a passthrough. */
  export interface MirrorHistoryAt {
    left: { x: number; y: number };
    right: { x: number; y: number };
    ageNs: bigint;
    interpolated: boolean;
  }

  /** Native position input. Produces silent CMD_POSE writes and records
   *  each accepted write in the native history ring. */
  export interface MirrorSink extends CoreObject<MirrorSink> {
    /** Typed volts IN port — runtime tag `"volts"`. */
    readonly pos_in: InPort<MirrorVolts>;
    probe(): {
      received: number;
      written: number;
      deduped: number;
      throttled: number;
      errors: number;
      /** Fairness-reserve deferrals (coalesced UPDATEs behind a pending
       *  request) — only when opted in (`fairnessMs > 0`; default off). */
      deferred: number;
      /** Governor multiplicative decreases. */
      backoffs: number;
      /** False once the device's write seam closed (release/disconnect). */
      open: boolean;
      /** The governed emission rate (0 when the governor is off). */
      effectiveRateHz: number;
      ceilingHz: number;
      /** The emission floor (µs) — no two UPDATEs closer than this. */
      minIntervalUs: number;
      governorState: "off" | "steady" | "seeking" | "backoff";
      /** ACK-RTT view — the session's serial-latency estimate reads
       *  p50 here at its stats throttle. */
      ackRttP50: number;
      ackRttP95: number;
      ackRttCount: number;
    };
    /** Live-retune the AIMD governor (partial update; named errors on bad
     *  ranges). `enabled: false` pins the fixed `minIntervalUs` gate exactly.
     *  The session sets `ceilingHz` = the global prediction_rate_hz.
     *  Defaults (docs/spec/controller/serial-protocol.md#rate-limits): ceilingHz 5000,
     *  floorHz 60, stepHz 125, evalMs 100, outqLow 256, outqHigh 1024,
     *  rttInflation 2, fairnessMs 0 (reserve OFF), maxDeferMs 100,
     *  minIntervalUs 200. */
    setGovernor(params: {
      enabled?: boolean;
      ceilingHz?: number;
      floorHz?: number;
      stepHz?: number;
      evalMs?: number;
      outqLow?: number;
      outqHigh?: number;
      rttInflation?: number;
      /** Defer UPDATEs behind a request pending this long; 0 = off. */
      fairnessMs?: number;
      maxDeferMs?: number;
      /** Emission floor in µs (0..1e6). */
      minIntervalUs?: number;
    }): void;
    historyLatest(): MirrorHistorySample | null;
    historyAt(tNs: bigint): MirrorHistoryAt | null;
  }

  /** Attach a native producer to the device’s shared pose target. */
  export function createMirrorSink(
    device: Device,
    options: {
      bias?: number;
      dv?: number;
      /** Graph node id for the link edge (default "controller"). */
      nodeId?: string;
    },
  ): MirrorSink;

  /** TEST-ONLY (core/test/45): a raw pty pair — a Device opens the slave
   *  `path`; the test reads the master `fd` (fs.readSync) to assert frames. */
  export function __serialTestPty(): { fd: number; path: string };


}
