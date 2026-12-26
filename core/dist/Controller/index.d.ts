// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import type { BufferLike } from "../types";

declare module "core/Controller" {
  /** Path to the resolved native module injected by JS loader */
  export const __origin__: string;

  export type FirmwareVersion = { major: number; minor: number; patch: number };
  export type CameraName = "C" | "L" | "R";
  export type LaneName = "L" | "R";
  export type LogLevel = "OFF" | "ERR" | "WARN" | "INFO" | "VERB";
  export type Profile = "baseline" | "lifted";
  export type Grant =
    | "granted"
    | "notRequested"
    | "noMirrorRecord"
    | "noBind"
    | "bindMismatch"
    | "storeIgnored"
    | "unsupported"
    | "mirrorModel";
  export type DisarmReason = "none" | "host" | "lease" | "crash" | "watchdog" | "fault";
  export type StatusName =
    | "Ok"
    | "Malformed"
    | "Unknown"
    | "Disabled"
    | "Busy"
    | "Range"
    | "Late"
    | "Full"
    | "Timeout"
    | "Stale"
    | "Slew"
    | "Acceleration"
    | "Join"
    | "Gap"
    | "Cancelled"
    | "Throttled"
    | "SafeMode"
    | "Storage"
    | "Overlap";
  /** Enum values the firmware sends that this build does not know decode as "unknown". */
  type Known<T extends string> = T | "unknown";

  export interface LaneStatus {
    playingSeq: number;
    /** One past the last queued segment; equals playingSeq on an idle lane. */
    tailSeq: number;
    free: number;
    /**
     * Tail pose in d: P3 of the last queued segment, else the rest pose of an
     * active brake, else the held pose. P0 of the next append on an idle lane.
     */
    x: number;
    y: number;
    moving: boolean;
    braking: boolean;
  }

  export interface ControllerState {
    enabled: boolean;
    disarm: Known<DisarmReason>;
    safeMode: boolean;
    storeIgnored: boolean;
    watchdogResets: number;
    /** DAC code. */
    bias: number;
    /** Controller µs at handling. */
    now: bigint;
    profile: Known<Profile>;
    grant: Known<Grant>;
    /** Indexed by lane: 0 left, 1 right. */
    lanes: [LaneStatus, LaneStatus];
    triggersFree: number;
    /** Maxima since the previous STATE read. */
    maxLoopGapUs: number;
    tickJitterUs: number;
    maxLateWriteUs: number;
    /** Packets dropped since boot. */
    txDropped: number;
    storeRevision: number;
    manifestDigest: number;
    /** Lifted profile: peak modelled envelope use per lane since the previous
     *  STATE read, 1 at the envelope; 0 in the baseline profile. */
    envelopePeak: [number, number];
    /** Tick interrupt time since the previous STATE read: entry to exit, and
     *  entry to the end of playback (DAC write and guard model step). */
    maxTickBusyUs: number;
    maxTickPlaybackUs: number;
    /** Longest trigger alarm interrupt since the previous STATE read. */
    maxTriggerBusyUs: number;
    /** Filter cut-off the filter clock is set to, Hz; the baseline setting
     *  while the drivers are off (profile and grant then read baseline and
     *  notRequested). */
    filterHz: number;
  }

  export interface EnableReply {
    enabled: boolean;
    profile: Known<Profile>;
    grant: Known<Grant>;
  }

  export interface EyeStrobe {
    /** Controller µs; 0n when unavailable. */
    strobeRise: bigint;
    strobeFall: bigint;
    seqAtRise: number;
    seqAtFall: number;
    /** d values written at each edge. */
    rise: { x: number; y: number };
    fall: { x: number; y: number };
  }

  export interface Exposure {
    id: number;
    frameId: number;
    cameras: CameraName[];
    status: Known<StatusName>;
    tTrigger: bigint;
    tRelease: bigint;
    left: EyeStrobe;
    right: EyeStrobe;
    maxLateWriteUs: number;
    /** Eyes the guard clamped while their strobe was open. */
    clamped: CameraName[];
  }

  export type FaultKind =
    | "underrun"
    | "lateSplice"
    | "guardClamped"
    | "lateTick"
    | "storeRecord"
    | "txDropped"
    | "logDropped"
    | "frameTimeout"
    | "usbCount";

  export interface Fault {
    kind: Known<FaultKind>;
    lane: LaneName | null;
    /** Repeats coalesced since the previous push. */
    count: number;
    at: bigint;
    seq: number;
    value: number;
  }

  export type StoreOp = "list" | "read" | "write" | "commit" | "delete" | "format" | "reload";
  export type RecordKind = "none" | "mirror" | "steering" | "camera" | "rig" | "binding";
  export type RecordSubject = "L" | "R" | "C" | "rig";

  export interface StoreEntry {
    kind: RecordKind | number;
    schema: number;
    subject: RecordSubject | number;
    length: number;
    /** 32 lowercase hex digits. */
    id: string;
    cameraSerial: number;
    crc32: number;
    status: Known<"ok" | "badCrc" | "unknownSchema" | "badLength">;
  }

  export type StoreReply =
    | { op: "list"; revision: number; digest: number; total: number; first: number; entries: StoreEntry[] }
    | { op: "read"; revision: number; index: number; offset: number; total: number; bytes: ArrayBuffer }
    | { op: "write"; offset: number; count: number }
    | { op: "commit" | "delete" | "format" | "reload"; revision: number; digest: number };

  export type BindResult = "match" | "mismatch" | "absent";

  export interface BindReply {
    /** Per role L, R, C. */
    results: [Known<BindResult>, Known<BindResult>, Known<BindResult>];
    /** Bit per role. */
    reassigned: number;
    revision: number;
  }

  export interface LinkStats {
    txBytes: number;
    rxBytes: number;
    txPackets: number;
    rxPackets: number;
    /** Kernel tty output-queue depth; 0 when `outqSupported` is false. */
    outqBytes: number;
    outqHighWater: number;
    outqSupported: boolean;
    /** EAGAIN and short writes on the non-blocking descriptor. */
    txSoftFail: number;
    /** Requests awaiting their reply. */
    inFlight: number;
    /** Request bytes queued behind a full kernel queue. */
    txQueuedBytes: number;
    /** STATE reads sent to keep the lease. */
    keepAlives: number;
    /** Replies and acknowledgements no request awaited, dropped. */
    staleReplies: number;
    /** STATE and FAULT pushes no newer than the last of their kind, dropped. */
    stalePushes: number;
    /** Frames that failed the checksum. */
    rxCorrupted: number;
    /** Requests failed with `lost`. */
    lostReplies: number;
    /** Deadline of motion-path requests (HALT, SEGMENTS, TRIGGERS). */
    motionDeadlineMs: number;
    ackRttMs: { p50: number; p95: number; max: number; count: number; baselineP50: number };
  }

  /**
   * A request refused by the controller rejects with `code` (a
   * `Protocol.Status` value) and `status` (its name); the message is the
   * controller's diagnostic. Transport failures carry `failure` instead:
   * `lost` when the reply will not come (a later request was answered first,
   * or a motion-path request passed its deadline; whether the controller
   * acted is unknown), `timeout` after 30 s without a reply.
   */
  export interface ControllerError extends Error {
    code?: number;
    status?: Known<StatusName>;
    failure?: "closed" | "timeout" | "lost" | "malformed" | "queueFull" | "writeError";
  }

  export const Protocol: {
    /** The firmware version this build requires. */
    readonly Version: Readonly<FirmwareVersion>;
    /** lib/Protocol/Limits.h. */
    readonly Limits: Readonly<
      Record<
        | "LEASE_US"
        | "DAC_MAX"
        | "DAC_FULL_SCALE_VOLTS"
        | "D_PER_VOLT"
        | "DIFFERENTIAL_VOLTS"
        | "D_MAX"
        | "NEUTRAL_BIAS"
        | "BIAS_MIN"
        | "BIAS_MAX"
        | "SLEW_D_PER_MS"
        | "ACCELERATION_D_PER_MS2"
        | "LIFTED_SLEW_D_PER_MS"
        | "LIFTED_ACCELERATION_D_PER_MS2"
        | "TICK_HZ"
        | "TICK_US"
        | "TICK_TOLERANCE_US"
        | "STEP_PER_TICK_D"
        | "JOIN_STEP_D_PER_MS"
        | "LIFTED_JOIN_STEP_D_PER_MS"
        | "LANE_SEGMENTS"
        | "SEGMENTS_PER_PACKET"
        | "REPEATS_PER_PACKET"
        | "SPLICE_LEAD_US"
        | "TRIGGER_QUEUE"
        | "TRIGGERS_PER_PACKET"
        | "TRIGGER_TOLERANCE_US"
        | "STROBE_MARGIN_US"
        | "BASELINE_FILTER_HZ"
        | "FCLK_PER_FILTER_HZ"
        | "LIFTED_SLEW_D_PER_MS"
        | "LIFTED_ACCELERATION_D_PER_MS2"
        | "LIFTED_JOIN_STEP_D_PER_MS"
        | "LIFTED_FILTER_HZ_MAX"
        | "LIFTED_OVERSHOOT"
        | "ENABLE_INTERVAL_US"
        | "BIAS_INTERVAL_US"
        | "STORE_COMMIT_INTERVAL_US"
        | "BIND_INTERVAL_US"
        | "FRAME_TIMEOUT_US"
        | "WATCHDOG_RESETS_SAFE"
        | "STORE_RECORD_BYTES"
        | "STORE_RECORDS"
        | "STORE_CHUNK_BYTES"
        | "STORE_LIST_ENTRIES",
        number
      >
    >;
    readonly Status: Readonly<Record<StatusName, number>>;
  };

  /**
   * One controller on a serial port. Requests are pipelined. While the
   * controller is enabled and the JS thread is responsive, the device reads
   * STATE whenever nothing was acknowledged for a quarter of the lease, so an
   * idle host keeps the lease; a stalled JS thread lets it lapse.
   */
  export class Device {
    constructor(port: string, baudrate?: number);
    /** False after close() or once the link dropped. */
    readonly connected: boolean;
    readonly stats: LinkStats;

    /** Reads VERSION and rejects unless it equals Protocol.Version. */
    verifyVersion(): Promise<FirmwareVersion>;
    state(): Promise<ControllerState>;
    /** Requests a profile (default baseline); the reply names the one granted. */
    enable(options?: { profile?: Profile }): Promise<EnableReply>;
    disable(): Promise<EnableReply>;
    /** DAC code; only while disabled. */
    setBias(code: number): Promise<number>;
    setLogLevel(level: LogLevel): Promise<LogLevel>;
    /** `body` is the request after the operation byte (lib/Protocol/Packet.h). */
    store(op: StoreOp, body?: BufferLike): Promise<StoreReply>;
    bind(request: {
      serials: [number, number, number];
      reassign?: boolean;
      role?: CameraName;
    }): Promise<BindReply>;

    /** Pushed on every autonomous disarm. One callback per kind; null unsubscribes. */
    onState(cb: ((state: ControllerState) => void) | null): void;
    onExposure(cb: ((exposure: Exposure) => void) | null): void;
    onFault(cb: ((fault: Fault) => void) | null): void;
    /** Controller log lines; they are also printed natively. */
    onLog(cb: ((text: string) => void) | null): void;
    /** Runs once if the link drops under us, after pending requests rejected; never after close(). */
    onClosed(cb: ((reason: string) => void) | null): void;

    /** Sends a silent ENABLE off, rejects pending requests and closes the port. Idempotent. */
    close(): void;
  }

  /** Test only: a pty pair. A Device opens `path`; the test speaks the controller side on `fd`. */
  export function __serialTestPty(): { fd: number; path: string };

  /** Test only: the termios flags of the tty behind `fd` (a pty master reports its slave's). */
  export function __serialTermios(fd: number): Record<string, boolean> & { VMIN: number; VTIME: number };

  /** Test only: HALT, SEGMENTS and TRIGGERS through the native link from a foreign thread. */
  export function __linkSelfTest(device: Device): Promise<{
    halt: {
      error: ControllerError | null;
      now: bigint;
      tailSeq: [number, number];
      tailId: number;
      /** Per lane, the [x, y] rest pose of the brake HALT started, else the held pose. */
      pose: [[number, number], [number, number]];
    };
    segments: {
      error: ControllerError | null;
      lane: number;
      now: bigint;
      playingSeq: number;
      tailSeq: number;
      free: number;
      /** The lane's tail pose. */
      x: number;
      y: number;
    };
    triggers: { error: ControllerError | null; now: bigint; tailId: number; free: number };
  }>;
}
