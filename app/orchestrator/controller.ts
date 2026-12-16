// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Orchestrator-side MEMS mirror controller. A non-Vue port of the device logic
// in the renderer `Controller.vue` (state is plain fields; the session reads and
// broadcasts it). Owns the serial `Device`; reuses the shared DAC math.

import {
  createMirrorSink,
  Protocol,
  Device,
  type LogLevel,
} from "core/Controller";
import type {
  CameraName,
  FirmwareVersion,
  FrameArg,
  MirrorSink,
} from "core/Controller";
import type { TrajectoryFrame, TrajectoryStatus } from "core/Controller"; // v2.2.0
import { SerialPort } from "serialport";
import { isVisitEvent, type VisitTransport } from "./visit-controller.js";
import {
  BASELINE_LPF_HZ,
  channels,
  dac2volt,
  origin,
  volt2dac,
  type Pos,
} from "@lib/controller-codec";
import { registerWorkload, type WorkloadHandle } from "./metering.js";
import { hostNowNs } from "./time-align.js";
import { trajectoryGraceUs } from "./trajectory-grace.js";

type PortInfo = Awaited<ReturnType<typeof SerialPort.list>>[number];

// Streams::CAPACITY, firmware/include/Streams.h — fixed-size table on the MCU.
export const STREAM_CAPACITY = 64;
/** Default host-side floor between two CMD_STREAM UPDATEs on one stream (ms)
 *  — the JS `StreamUpdateGate` and, via `createNativeMirrorSink`, the native
 *  MirrorSink's `minIntervalUs`. Tunable per controller
 *  (`Controller.streamMinIntervalMs`); this is only the default.
 *
 *  Derivation (docs/spec/controller/serial-protocol.md#rate-limits): the old 1 ms was
 *  sized for the 2 MHz shared DAC bus (~150 µs per committed position). The
 *  V0.1 board's two concurrent 10–20 MHz buses commit one in ~10 µs; with
 *  ~3–5 µs of firmware COBS decode + handler per 24-byte UPDATE the MCU
 *  sustains ~65 kHz of DAC-committed updates. 0.2 ms (5 kHz) keeps the MCU
 *  loop ≤ ~8 % busy with updates — half of the old 1 kHz × 150 µs — and the
 *  firmware coalesces anything faster (latest wins per loop iteration), so
 *  the device loop stays protected; the serial governor still backs off on
 *  USB/tty pressure. */
export const STREAM_MIN_UPDATE_INTERVAL_MS = 0.2;

// Minimum firmware/protocol version exposing the targeted MEMS-recovery reset
// (System::Reset MEMS type). Older firmware REJects the unknown enum, so
// `recoverMems()`/`v21Capable` gate on this — the v2Capable major-only version
// gate taken one level finer (major.minor.patch).
export const RECOVER_MEMS_MIN_VERSION = {
  major: 2,
  minor: 1,
  patch: 0,
} as const;

// Minimum firmware/protocol version for CMD_TRAJECTORY (`uploadTrajectory`).
export const TRAJECTORY_MIN_VERSION = { major: 2, minor: 2, patch: 0 } as const;

// Firmware limits (lib/Protocol/Packet.h Trajectory::CHUNK_SAMPLES,
// firmware/include/Trajectory.h). Checked host-side so
// a bad spec fails before anything goes on the wire; the firmware REJects past
// them anyway.
export const TRAJECTORY_CHUNK_SAMPLES = 12;
export const TRAJECTORY_MAX_TABLES = 4;
export const TRAJECTORY_MAX_SAMPLES = 4096;
export const TRAJECTORY_MAX_UNIFORM_SAMPLES = 2048;
export const TRAJECTORY_UNIFORM_CHUNK_SAMPLES = 30;
export const TRAJECTORY_MAX_MARKERS = 8;
// DATA chunks kept in flight during an upload (ACK-backed, pipelined).
const TRAJECTORY_UPLOAD_WINDOW = 8;
// The retired-table grace rule (pure, shared with the controller node).
export {
  TRAJECTORY_GRACE_SLACK_US,
  TRAJECTORY_STROBE_MARGIN_US,
  trajectoryGraceUs,
} from "./trajectory-grace.js";

/** Host-steady NANOSECONDS → MCU-clock MICROSECONDS — the inverse of the
 *  FIN decode (`hostNs = mcuUs * 1000 + clockOffsetNs`). Rounds to the nearest
 *  µs; a time before the MCU epoch clamps to 0n (which every v2.2.0 surface
 *  reads as "now"). */
export function hostNsToMcuUs(hostNs: bigint, clockOffsetNs: bigint): bigint {
  const ns = hostNs - clockOffsetNs;
  return ns <= 0n ? 0n : (ns + 500n) / 1000n;
}

/** MCU-clock µs → trusted host-steady ns (the FIN / push decode boundary). */
export function mcuUsToHostNs(mcuUs: bigint, clockOffsetNs: bigint): bigint {
  return mcuUs * 1000n + clockOffsetNs;
}

/** Splits `samples` into CMD_TRAJECTORY DATA chunks of at most `size`. */
export function chunkTrajectorySamples<T>(
  samples: readonly T[],
  size = TRAJECTORY_CHUNK_SAMPLES,
): Array<{ firstIndex: number; samples: T[] }> {
  if (!Number.isInteger(size) || size < 1)
    throw new Error("chunk size must be >= 1");
  const out: Array<{ firstIndex: number; samples: T[] }> = [];
  for (let i = 0; i < samples.length; i += size)
    out.push({ firstIndex: i, samples: samples.slice(i, i + size) });
  return out;
}

/** `a >= b` over (major, minor, patch) firmware versions. */
function versionAtLeast(
  a: FirmwareVersion,
  b: { major: number; minor: number; patch: number },
): boolean {
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch >= b.patch;
}

function samePos(a: Pos, b: Pos): boolean {
  return a.x === b.x && a.y === b.y;
}

function clonePos(pos: Pos): Pos {
  return { x: pos.x, y: pos.y };
}

/** Decode a 4-channel DAC vector — either an `actuate()` ACK readback or a
 *  locally-computed `channels()` array — into an {x,y} volt pair (the
 *  differential pairs 0-1 / 2-3 via `dac2volt`). Shared by `actuate()`'s
 *  readback decode and `predictVolts()` so the streamed local prediction is
 *  byte-for-byte the same math as the awaited readback. */
function decodeChannels(chan: readonly number[]): Pos {
  return { x: dac2volt(chan[0] - chan[1]), y: dac2volt(chan[2] - chan[3]) };
}

export class StreamIdPool {
  private readonly inUse = new Set<number>();

  constructor(readonly capacity = STREAM_CAPACITY) {}

  allocate(): number {
    for (let candidate = 0; candidate < this.capacity; candidate++) {
      if (!this.inUse.has(candidate)) {
        this.inUse.add(candidate);
        return candidate;
      }
    }
    throw new Error(`Stream capacity (${this.capacity}) exceeded`);
  }

  release(id: number): void {
    this.inUse.delete(id);
  }
}

export class StreamUpdateGate {
  private lastLeft: Pos;
  private lastRight: Pos;
  private lastSentAt: number;

  /** `minIntervalMs` is a number or a live getter (a controller's tunable
   *  `streamMinIntervalMs`, read on every `accept`). */
  constructor(
    initial: { left: Pos; right: Pos },
    private readonly minIntervalMs:
      | number
      | (() => number) = STREAM_MIN_UPDATE_INTERVAL_MS,
    now = performance.now(),
  ) {
    this.lastLeft = clonePos(initial.left);
    this.lastRight = clonePos(initial.right);
    this.lastSentAt = now;
  }

  accept(next: { left: Pos; right: Pos }, now = performance.now()): boolean {
    if (
      samePos(next.left, this.lastLeft) &&
      samePos(next.right, this.lastRight)
    )
      return false;
    const minIntervalMs =
      typeof this.minIntervalMs === "function"
        ? this.minIntervalMs()
        : this.minIntervalMs;
    if (now - this.lastSentAt < minIntervalMs) return false;
    this.lastLeft = clonePos(next.left);
    this.lastRight = clonePos(next.right);
    this.lastSentAt = now;
    return true;
  }

  /** Record `next` as sent WITHOUT the dedupe / min-interval checks — the
   *  forced-UPDATE path (`StreamHandle.update(pos, { force: true })`). */
  force(next: { left: Pos; right: Pos }, now = performance.now()): void {
    this.lastLeft = clonePos(next.left);
    this.lastRight = clonePos(next.right);
    this.lastSentAt = now;
  }

  /** The accepted pose never reached the wire (a latest-wins drop under
   *  back-pressure): forget it for DEDUPE so the next push — even the same
   *  pose — is sent, while the min-interval still paces the retry. */
  forgetLast(): void {
    this.lastLeft = { x: NaN, y: NaN };
    this.lastRight = { x: NaN, y: NaN };
  }
}

/** A CMD_STREAM handle: a named,
 *  continuously-updatable mirror-position target. `update()` is fire-and-
 *  forget (seq=0, multi-kHz-safe — see STREAM_MIN_UPDATE_INTERVAL_MS) — it
 *  never resolves/rejects, matching the protocol's design (the firmware
 *  sends no response for it at all), and is written immediately: it never
 *  waits behind an awaited request. */
export interface StreamHandle {
  readonly id: number;
  /** Returns true when the UPDATE was written to the wire, false when the
   *  gate deduped/paced it or a latest-wins drop discarded it. `force`
   *  bypasses the gate's dedupe + min-interval (one-off re-assertions — the
   *  controller node uses it to take the DAC back after an uploaded
   *  trajectory STOPs, when the pose may equal the last one sent); never use
   *  it per tick. */
  update(pos: { left: Pos; right: Pos }, opts?: { force?: boolean }): boolean;
  close(): Promise<void>;
}

/** One sample of an uploaded trajectory: the mirror target `tOffsetUs` into
 *  the period (volts, like every Pos surface). */
export interface TrajectorySample {
  tOffsetUs: number;
  left: Pos;
  right: Pos;
}

/** A trigger placed inside the period: fires `cameras` once per cycle when
 *  the phase crosses `tOffsetUs`, through the firmware capture engine. */
export interface TrajectoryMarker {
  tOffsetUs: number;
  /** Default L+R. */
  cameras?: CameraName[] | number;
  pulseUs: number;
}

export interface TrajectorySpec {
  /** Strictly increasing offsets. Timestamped tables may end with a one-sided
   * terminal sample at periodUs (firmware >=2.5), starting from phase zero;
   * all other offsets lie in [0, periodUs). Uniform tables exclude periodUs. */
  samples: TrajectorySample[];
  periodUs: number;
  /** Up to TRAJECTORY_MAX_MARKERS. */
  markers?: TrajectoryMarker[];
  /** Hold each sample until the next instead of linear interpolation. */
  step?: boolean;
  /** Compact per-eye rounded uniform grid; requires firmware >= 2.4.0. */
  uniform?: boolean;
  /** Independent eye lane; requires firmware >= 2.3.0. Omit both for synced. */
  leftOnly?: boolean;
  rightOnly?: boolean;
}

/** A decoded SYN CMD_TRAJECTORY push — `FrameOutcome` conventions (volts,
 *  OWNER-APPLIED trusted host-steady ns). `marker` is null for the run-level
 *  ENDED / CANCELLED pushes; positions/timestamps are only meaningful when
 *  `status === "OK"` (BUSY carries the missed marker's due time in tTrigger). */
export interface TrajectoryFrameOutcome {
  trajectoryId: number;
  marker: number | null;
  cycle: number;
  status: TrajectoryStatus;
  frameId: number;
  tTrigger: bigint;
  tExposure: bigint;
  left: Pos;
  right: Pos;
}

/** An uploaded (committed) MCU trajectory table. */
export interface TrajectoryHandle {
  readonly id: number;
  /** START at host-steady `atHostNs` (default: now) for `cycles` (default 0 =
   *  forever). The mirror pre-positions at phase 0 until then. */
  start(atHostNs?: bigint, cycles?: number): Promise<void>;
  /** STOP: the mirror holds its last position; the next stream write takes
   *  the DAC back. Idempotent. */
  stop(): Promise<void>;
  /** DELETE (stops first) and release the table id. Idempotent. */
  dispose(): Promise<void>;
  /** Subscribe to this table's pushes; returns the unsubscribe function. */
  onFrame(cb: (frame: TrajectoryFrameOutcome) => void): () => void;
}

/** Every table id is held or in grace. */
export class TrajectoryCapacityError extends Error {
  constructor() {
    super(`Trajectory capacity (${TRAJECTORY_MAX_TABLES} tables) exceeded`);
    this.name = "TrajectoryCapacityError";
  }
}

/** Host-side validation of a trajectory spec against the firmware limits —
 *  throws a descriptive Error, so a bad spec never reaches the wire. */
export function validateTrajectorySpec(spec: TrajectorySpec): void {
  const { samples, periodUs, markers = [] } = spec;
  if (spec.leftOnly && spec.rightOnly) throw new Error("Choose exactly one trajectory eye");
  if (!Number.isInteger(periodUs) || periodUs <= 0 || periodUs > 0xffffffff)
    throw new Error("periodUs must be a positive integer (µs)");
  if (samples.length === 0)
    throw new Error("a trajectory needs at least one sample");
  if (samples.length > TRAJECTORY_MAX_SAMPLES)
    throw new Error(
      `a trajectory holds at most ${TRAJECTORY_MAX_SAMPLES} samples`,
    );
  if (spec.uniform) {
    if (!spec.leftOnly && !spec.rightOnly) throw new Error("Uniform trajectory requires exactly one eye lane");
    if (samples.length > TRAJECTORY_MAX_UNIFORM_SAMPLES) throw new Error("Uniform trajectory holds at most 2048 samples per eye");
    if (periodUs < samples.length) throw new Error("Uniform grid timestamps must be unique (period >= count)");
  }
  samples.forEach((s, i) => {
    if (spec.uniform && s.tOffsetUs !== Math.round(i * periodUs / samples.length))
      throw new Error(`sample ${i}: uniform tOffsetUs must equal round(index * periodUs / count)`);
    if (
      !Number.isInteger(s.tOffsetUs) ||
      s.tOffsetUs < 0 ||
      s.tOffsetUs > periodUs ||
      (s.tOffsetUs === periodUs && (spec.uniform || i !== samples.length - 1))
    )
      throw new Error(
        `sample ${i}: tOffsetUs must be an integer in [0, periodUs), except the final timestamped terminal endpoint`,
      );
    if (s.tOffsetUs === periodUs && (samples.length < 2 || samples[0].tOffsetUs !== 0))
      throw new Error("Terminal endpoint requires a phase-zero sample and at least two samples");
    if (i > 0 && s.tOffsetUs <= samples[i - 1].tOffsetUs)
      throw new Error(`sample ${i}: tOffsetUs must be strictly increasing`);
  });
  if (markers.length > TRAJECTORY_MAX_MARKERS)
    throw new Error(
      `a trajectory holds at most ${TRAJECTORY_MAX_MARKERS} markers`,
    );
  markers.forEach((m, i) => {
    if (
      !Number.isInteger(m.tOffsetUs) ||
      m.tOffsetUs < 0 ||
      m.tOffsetUs >= periodUs
    )
      throw new Error(
        `marker ${i}: tOffsetUs must be an integer in [0, periodUs)`,
      );
    if (!Number.isInteger(m.pulseUs) || m.pulseUs <= 0)
      throw new Error(`marker ${i}: pulseUs must be a positive integer`);
  });
}

/** A native mirror sink bound to a live MCU stream (native-compose-
 *  controller.md): `sink` exposes `pos_in` + the native history queries;
 *  `close()` releases the sink then TERMINATEs the stream (idempotent). */
export interface NativeMirrorSinkHandle {
  readonly sink: MirrorSink;
  /** The bound MCU stream's id — the CMD_FRAME target for trigger-sync capture
   *  on this sink's stream (spec disparity-scope §trigger-sync). */
  readonly streamId: number;
  close(): Promise<void>;
}

/** `Controller.frame()`'s decoded result — DAC channels converted to volts,
 *  matching `actuate()`'s existing convention. Distinct from core's raw
 *  `FrameResult` (`core/Controller`), which is in wire units. */
export interface FrameOutcome {
  /** Stable per-capture frame identity (FIN `frame_id`) — binds this
   *  outcome to the exact camera frame it produced, for downstream recorder
   *  metadata. */
  frameId: number;
  stream: number;
  /** OWNER-APPLIED TRUSTED TIME (unified-time): host-steady-domain
   *  NANOSECONDS — the raw MCU µs ×1000 plus the controller's calibrated dt
   *  (0 until `setClockOffsetNs`, i.e. raw µs-resolution ns). Downstream
   *  nodes NEVER re-correct these. */
  tTrigger: bigint;
  tExposure: bigint;
  /** Exposure-AVERAGED mirror voltage for this frame (MEMS voltage
   *  sampled at exposure start AND finish, then averaged), converted DAC→volts
   *  like `actuate()`. */
  left: Pos;
  right: Pos;
}

export class Controller {
  /** First serial port whose fields all match `match` (e.g. vendor/product id). */
  static async match(match: Partial<PortInfo>): Promise<PortInfo | undefined> {
    search: for (const info of await SerialPort.list()) {
      for (const [k, v] of Object.entries(match))
        if (info[k as keyof PortInfo] !== v) continue search;
      return info;
    }
  }

  private readonly device: Device;
  readonly ready: Promise<void>;
  /** Serial port path (e.g. `/dev/tty…`) — the identity behind this device's
   *  `controller:<port>` serial meter. The controller NODE folds that meter
   *  into its stats by this key on bind. */
  readonly port: string;
  readonly serialNumber?: string;
  private bias = 0;
  // Owner-applied dt (unified-time): host-steady-ns offset mapping
  // the MCU µs clock into the trusted domain. 0 until calibration (the ping
  // on connect); atomically swapped on mid-task re-calibration (the
  // controller session re-pings every 30 s) — outcomes decoded after the
  // swap carry the new offset.
  private _clockOffsetNs = 0n;
  private _clockCalibrated = false;
  private clockPingMisses = 0;
  /** The installed MCU→host offset (host-steady ns at MCU µs 0; 0n before
   *  calibration), read-only — `hostNs = mcuUs * 1000 + clockOffsetNs`. A
   *  re-ping replaces it (`setClockOffsetNs`); a consumer that anchored an
   *  instant on the old offset (MirrorLink's trajectory start, carried in MCU
   *  µs) re-bases its host-ns view by the difference. */
  get clockOffsetNs(): bigint {
    return this._clockOffsetNs;
  }
  /** Install the calibrated MCU→host offset (from `pingControllerOffset`).
   *  Every FIN timestamp surfaced after this call is trusted host-ns. Marks
   *  the clock calibrated and clears the consecutive-miss count. */
  setClockOffsetNs(offsetNs: bigint): void {
    this._clockOffsetNs = offsetNs;
    this._clockCalibrated = true;
    this.clockPingMisses = 0;
  }
  /** A calibration ping round produced no offset (timed out or failed). Two
   *  misses IN A ROW mark the clock uncalibrated again (`clockCalibrated`
   *  false) — the last offset stays installed, but is no longer vouched for;
   *  the next landed ping restores it. */
  noteClockPingMissed(): void {
    this.clockPingMisses++;
    if (this.clockPingMisses >= 2) this._clockCalibrated = false;
  }
  /** True once a calibration ping landed (`setClockOffsetNs`); false again
   *  after two consecutive missed pings (`noteClockPingMissed`). MirrorLink
   *  refuses to scan while false: its trajectory start instant and every
   *  marker timestamp ride this offset. */
  get clockCalibrated(): boolean {
    return this._clockCalibrated;
  }
  private _enabled = false;
  private enableGeneration = 0;
  /** Host-side floor between two UPDATEs on one stream (ms): the JS
   *  `StreamUpdateGate` reads it live on every update; native sinks take it
   *  as `minIntervalUs` at creation. Default STREAM_MIN_UPDATE_INTERVAL_MS. */
  streamMinIntervalMs = STREAM_MIN_UPDATE_INTERVAL_MS;
  // Firmware version resolved by verifyVersion() during `ready` — retained so
  // version-gated surfaces finer than v2Capable (e.g. recoverMems, >= 2.1.0)
  // can compare minor/patch. null until `ready` resolves, or if verifyVersion
  // yields nothing (a v1 device / a test fake).
  private firmwareVersion: FirmwareVersion | null = null;
  private _pos: { left: Pos; right: Pos } = origin;
  private readonly streamIds = new StreamIdPool();
  // Live-stream telemetry: `count` accumulates between `streamSnapshot()`
  // calls, which reset it — the caller's sampling interval turns the raw
  // count into a rolling Hz. `left`/`right` are the last-sent target, for the
  // profiler's per-stream XY position pad.
  private readonly streamStats = new Map<
    number,
    { count: number; left: Pos; right: Pos }
  >();
  /** Observe-only serial WRITE meter. One `packets` output is emitted on
   *  every packet pushed to the wire — the awaited `set`/`actuate`/stream
   *  create+terminate + `frame` paths AND the fire-and-forget stream `update`
   *  hot path — so the serial send rate becomes a first-class
   *  `perfSnapshot.workloads` row (`controller:<port>`) the profiler sorts
   *  and flags. The `actuate()` round-trip is also timed as busy. NEVER gates:
   *  `emit`/`measure` are safe no-ops post-dispose and always run the wrapped
   *  send unchanged (the metering "observe, never gate" contract). */
  private readonly serialMeter: WorkloadHandle;

  constructor(
    info: PortInfo,
    readonly dv: number = 170.0,
    bias: number = 90.0,
    lpf: number = BASELINE_LPF_HZ,
    log_level: LogLevel = "INFO",
  ) {
    this.port = info.path;
    this.serialNumber = info.serialNumber;
    this.serialMeter = registerWorkload(`controller:${info.path}`, {
      inputs: [],
      outputs: ["packets"],
    });
    this.device = new Device(info.path);
    const device = this.device;
    this.ready = (async () => {
      // Must run before anything two-phase-sensitive (createStream/frame,
      // and actuate/trigger's `.accepted`). Never throws on a version
      // *mismatch* (only on a transport failure): old firmware just keeps
      // device.v2Capable false (v1-compat).
      // Retain the resolved version for the finer-grained recover gate
      // (v21Capable). `?? null` tolerates a device/fake that resolves nothing.
      this.firmwareVersion = (await device.verifyVersion()) ?? null;
      // Pipelined: requests are matched by seq and the firmware handles them
      // in wire order, so the disable → bias → LPF → log-level sequence is
      // written back-to-back (one round trip, not four). Each call writes
      // synchronously, so the wire order is the call order (Bias is REJected
      // while enabled — Enable(false) still lands first).
      await Promise.all([
        this.disable(),
        this.setBias(bias),
        this.setLPF(lpf),
        this.setLogLevel(log_level),
      ]);
    })();
  }

  get connected() {
    return this.device.connected;
  }
  /** `cb` runs once if the serial link drops (unplug, hangup, read error). */
  onClosed(cb: (reason: string) => void): void {
    this.device.onClosed(cb);
  }
  get enabled() {
    return this._enabled;
  }
  get pos() {
    return this._pos;
  }
  /** Differential-axis envelope that also keeps both DAC electrodes on 0..200 V rails. */
  get trajectoryVoltageLimit(): number {
    if (!Number.isFinite(this.bias) || this.bias < 0 || this.bias > 200 || !Number.isFinite(this.dv) || this.dv < 0)
      throw new Error('Invalid controller bias or differential voltage envelope');
    return Math.max(0, Math.min(this.dv, 2 * this.bias, 2 * (200 - this.bias)));
  }
  get trajectoryBiasVolts(): number { return this.bias; }
  /** See `ready` — set once `verifyVersion()` resolves. CMD_STREAM/CMD_FRAME
   *  (createStream/frame below) don't exist at all on v1 firmware, unlike
   *  actuate/trigger's v1-compat fallback — so they hard-require this. */
  get v2Capable() {
    return this.device.v2Capable;
  }
  /** True once `ready` has confirmed firmware >= 2.1.0 — the version that adds
   *  the System::Reset MEMS recovery type. Finer-grained
   *  sibling of `v2Capable` (which gates on the major number only); gates
   *  `recoverMems()` and the renderer's "Recover mirror" affordance. */
  get v21Capable() {
    return (
      this.firmwareVersion != null &&
      versionAtLeast(this.firmwareVersion, RECOVER_MEMS_MIN_VERSION)
    );
  }
  /** True once `ready` has confirmed firmware >= 2.2.0 — CMD_TRAJECTORY
   *  (`uploadTrajectory`). */
  get v22Capable() {
    return (
      this.firmwareVersion != null &&
      versionAtLeast(this.firmwareVersion, TRAJECTORY_MIN_VERSION)
    );
  }
  /** One-sided timestamped terminal endpoints (protocol 2.5.0). */
  get terminalTrajectoryCapable() {
    return this.firmwareVersion != null && versionAtLeast(this.firmwareVersion, {major: 2, minor: 5, patch: 0});
  }
  get rollingVisitCapable() {
    return this.v2Capable && this.firmwareVersion != null &&
      versionAtLeast(this.firmwareVersion, { major: 2, minor: 6, patch: 0 });
  }
  async visitSettings() {
    const lpf = Number(await this.get<number>(Protocol.Config.LPF));
    return { firmware: this.firmwareVersion, bias: this.bias, dv: this.dv, lpf };
  }
  /** Compact uniform per-eye table upload support (protocol 2.4.0). */
  get uniformTrajectoryCapable() {
    return this.firmwareVersion != null && versionAtLeast(this.firmwareVersion, {major: 2, minor: 4, patch: 0});
  }
  /** Independent per-eye playback support (protocol 2.3.0). */
  get v23Capable() {
    return this.firmwareVersion != null && versionAtLeast(this.firmwareVersion, {major: 2, minor: 3, patch: 0});
  }
  /** Cumulative serial byte/packet counters — the caller derives rates by
   *  diffing successive samples, same pattern as `streamSnapshot()`'s Hz. */
  get stats() {
    return this.device.stats;
  }

  /** Live per-stream `{id, hz, left, right}` snapshot, resetting each
   *  stream's call counter — call at a fixed interval (`intervalSec`) so
   *  `hz` is meaningful. */
  streamSnapshot(
    intervalSec: number,
  ): Array<{ id: number; hz: number; left: Pos; right: Pos }> {
    const out: Array<{ id: number; hz: number; left: Pos; right: Pos }> = [];
    for (const [id, s] of this.streamStats) {
      out.push({ id, hz: s.count / intervalSec, left: s.left, right: s.right });
      s.count = 0;
    }
    return out;
  }

  release() {
    this.serialMeter.dispose();
    this.device.release();
  }

  // `prop: any` like set() below: the d.ts `PacketFactory` type is not
  // exported, and `Parameters<Device["get"]>[0]` collapses the generic to
  // PacketFactory<unknown>, which no concrete factory is assignable to
  // (contravariant input). Callers pin the decode type via <T>.
  private get<T>(prop: any) {
    if (!this.device.connected) throw new Error("Controller not connected");
    // A GET is one serial write too — same observe-only accounting as set()
    // below (covers readTimestamp's calibration pings).
    this.serialMeter.emit("packets");
    return this.device.get(prop) as Promise<T>;
  }
  private set<T>(prop: any, arg: T) {
    if (!this.device.connected) throw new Error("Controller not connected");
    // Covers enable/disable/setBias/setLPF/setLogLevel/trigger — every config
    // + command write routed through here is one serial packet.
    this.serialMeter.emit("packets");
    return this.device.set(prop, arg as any);
  }

  get info() {
    return this.device.get(Protocol.System.Info);
  }
  get version() {
    return this.device.get(Protocol.System.Version);
  }

  /** Output counts as possibly on from the moment ENABLE is sent until a
   *  DISABLE is acknowledged, whatever happens to the ENABLE's reply. */
  async enable() {
    const sent = this.set(Protocol.System.Enable, true);
    this._enabled = true;
    this.enableGeneration++;
    await sent;
  }
  /** A late DISABLE reply leaves output possibly on when an ENABLE was sent
   *  after that DISABLE. */
  async disable() {
    const generation = this.enableGeneration;
    await this.set(Protocol.System.Enable, false);
    if (generation !== this.enableGeneration) return;
    this._enabled = false;
    this._pos = origin;
  }

  /** Re-initialize the MEMS DACs WITHOUT dropping the session.
   *  Sends System::Reset(MEMS = 2), which runs the MEMS::enable() re-init
   *  (AD5664R software reset + reference/DAC power-on + neutral bias) WITHOUT
   *  cycling the driver rail or clearing the stream table — the app-side
   *  "recover mirror" action. Single-phase:
   *  resolves on ACK, propagates the firmware REJ as a rejection (the firmware
   *  REJs when the system is disabled). Requires firmware >= 2.1.0 (older
   *  firmware REJects the unknown enum), guarded locally like createStream()'s
   *  v2 gate. `"MEMS"` is the EnumPacket name the firmware maps to wire value
   *  2 (Reset::Type::MEMS). Deliberately does NOT touch `_pos`/`_enabled`: the
   *  session stays enabled and its target unchanged across the recovery. */
  async recoverMems(): Promise<void> {
    if (!this.device.connected) throw new Error("Controller not connected");
    if (!this.v21Capable)
      throw new Error(
        "recoverMems requires firmware >= 2.1.0 (System::Reset MEMS type unavailable)",
      );
    await this.set(Protocol.System.Reset, "MEMS");
  }

  /** Clock-calibration ping (unified-time): the MCU's
   *  current clock in MICROSECONDS as a uint64 `bigint`, stamped
   *  firmware-side at packet parse time so the reading's jitter stays at the
   *  serial-latency floor. RAW BY CONTRACT — this is the calibration
   *  primitive itself; owner-applied dt (setClockOffsetNs) deliberately does
   *  NOT apply here, unlike every other surfaced timestamp. Requires
   *  firmware >= v1.1 (older firmware REJects the unknown property). */
  async readTimestamp(): Promise<bigint> {
    const ts = await this.get<BigInt>(Protocol.System.Timestamp);
    return ts.valueOf();
  }
  setLogLevel(level: LogLevel) {
    return this.set(Protocol.Config.Log, level);
  }
  async setLPF(value: number) {
    if (value !== BASELINE_LPF_HZ) throw new Error("Only the 120 Hz mirror LPF is supported");
    if (this.enabled) throw new Error("Disable mirror output before setting the LPF");
    const applied = await this.set(Protocol.Config.LPF, value);
    if (applied?.valueOf() !== value) throw new Error("Controller did not confirm the 120 Hz mirror LPF");
    return value;
  }
  async setBias(value: number) {
    const bias = await this.set(Protocol.Config.Bias, volt2dac(value));
    this.bias = dac2volt(Number(bias));
    return this.bias;
  }

  async actuate(pos: { left?: Pos; right?: Pos }, settleTime = 0) {
    // `settle_time`/`complete_time` are the NATIVE core `Device.set` protocol
    // field names — they stay snake_case at this boundary; only the
    // wire-facing param/return are camelCased.
    this.serialMeter.emit("packets");
    // `measure` times the actuate round-trip as busy while running the send
    // unchanged (span stays open until the awaited set settles).
    const { left, right, complete_time } = await this.serialMeter.measure(() =>
      this.device.set(Protocol.Command.Actuate, {
        left: channels(pos.left ?? this._pos.left, this.bias, this.dv),
        right: channels(pos.right ?? this._pos.right, this.bias, this.dv),
        settle_time: settleTime,
      }),
    );
    const new_pos = {
      left: decodeChannels(left),
      right: decodeChannels(right),
    };
    this._pos = new_pos;
    return { ...new_pos, completeTime: complete_time ?? 0 };
  }

  /**
   * Locally predict the actuated volts for `pos` WITHOUT a serial round-trip:
   * the exact `channels()`→`dac2volt` math `actuate()` applies to the ACK
   * readback, assuming the firmware echoes the commanded channels (verify the
   * prediction against a sampled real readback on hardware). This lets the fire-
   * and-forget streaming actuation path (the controller thread node,
   * `controller-node.ts`) publish telemetry /
   * fovea-wrap volts without paying the awaited readback the streaming protocol
   * has no response for anyway. Pure: reads only `pos`, `_pos` (fallback for an
   * unspecified axis), `bias`, and `dv` — no serial I/O, no mutation.
   */
  predictVolts(pos: { left?: Pos; right?: Pos }): { left: Pos; right: Pos } {
    return {
      left: decodeChannels(
        channels(pos.left ?? this._pos.left, this.bias, this.dv),
      ),
      right: decodeChannels(
        channels(pos.right ?? this._pos.right, this.bias, this.dv),
      ),
    };
  }

  /** Mirror a STREAMED target into the local `pos` (v2 fire-and-forget has no
   *  readback). The controller node feeds the predicted volts it just applied so
   *  `pos` stays live for readers that expect the awaited-actuate invariant —
   *  calibrate voltage capture, drift derivation. LOCAL only: sends nothing to
   *  the wire (the CMD_STREAM update already carries the command). */
  applyStreamedPos(pos: { left: Pos; right: Pos }): void {
    this._pos = { left: clonePos(pos.left), right: clonePos(pos.right) };
  }

  trigger(duration_ns: number) {
    return this.set(Protocol.Command.Trigger, duration_ns);
  }

  // --- Protocol v2: streams + synced-frame requests -----------------------
  // Deliberately independent of `this._pos`/`actuate()` — mixing Actuate
  // writes with an active stream leaves `Streams::snapshot()` reporting the
  // stream's target rather than the DAC's actual (Actuate-set) state; callers
  // should pick one.

  /** Creates a CMD_STREAM (id auto-allocated, 0..63 — Streams::CAPACITY).
   *  ACK-backed (protocol-level single-phase: ACK/REJ, no FIN). */
  async createStream(pos: { left: Pos; right: Pos }): Promise<StreamHandle> {
    if (!this.device.connected) throw new Error("Controller not connected");
    if (!this.device.v2Capable)
      throw new Error(
        "createStream requires v2-capable firmware (verifyVersion() has not confirmed compatibility)",
      );
    const id = this.streamIds.allocate();
    try {
      this.serialMeter.emit("packets");
      await this.device.set(Protocol.Command.MirrorStream, {
        op: "CREATE",
        id,
        left: channels(pos.left, this.bias, this.dv),
        right: channels(pos.right, this.bias, this.dv),
      });
    } catch (error) {
      this.streamIds.release(id);
      throw error;
    }
    this.streamStats.set(id, { count: 0, left: pos.left, right: pos.right });
    const gate = new StreamUpdateGate(pos, () => this.streamMinIntervalMs);
    let closed = false;
    return {
      id,
      update: (next, opts) => {
        if (closed) throw new Error(`Stream ${id} is closed`);
        if (opts?.force) gate.force(next);
        else if (!gate.accept(next)) return false;
        try {
          this.device.fireAndForget(Protocol.Command.MirrorStream, {
            op: "UPDATE",
            id,
            left: channels(next.left, this.bias, this.dv),
            right: channels(next.right, this.bias, this.dv),
          });
        } catch {
          // Latest-wins drop (full kernel queue / requests queued ahead —
          // counted natively in txSoftFail, the governor's signal). Never
          // throw into the caller's hot path (native-sink parity); re-arm the
          // dedupe so a resting target is re-sent on the next push.
          gate.forgetLast();
          return false;
        }
        // The ~kHz-capable stream hot path — `emit` is an O(1) counter bump,
        // never a gate on the fire-and-forget write.
        this.serialMeter.emit("packets");
        const stats = this.streamStats.get(id);
        if (stats) {
          stats.count++;
          stats.left = next.left;
          stats.right = next.right;
        }
        return true;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          this.serialMeter.emit("packets");
          await this.device.set(Protocol.Command.MirrorStream, {
            op: "TERMINATE",
            id,
          });
        } finally {
          this.streamIds.release(id);
          this.streamStats.delete(id);
        }
      },
    };
  }

  /**
   * native-compose-controller.md: create the MCU stream (ACK-backed, same
   * guards as {@link createStream}) and attach a NATIVE pos_in sink to the
   * device's write seam — the UPDATE path (gate + channels() + fire-and-
   * forget + history) then runs entirely native off a port link's delivery
   * thread. JS KEEPS stream lifecycle ownership: `close()` releases the sink
   * (writes stop) and TERMINATEs the stream (quiesce unchanged).
   */
  async createNativeMirrorSink(
    pos: { left: Pos; right: Pos },
    nodeId = "controller",
  ): Promise<NativeMirrorSinkHandle> {
    const stream = await this.createStream(pos);
    const sink = createMirrorSink(this.device, {
      streamId: stream.id,
      bias: this.bias,
      dv: this.dv,
      nodeId,
    });
    // One tunable for both update paths: the native gate's emission floor.
    sink.setGovernor?.({
      minIntervalUs: Math.round(this.streamMinIntervalMs * 1000),
    });
    let closed = false;
    return {
      sink,
      streamId: stream.id,
      close: async () => {
        if (closed) return;
        closed = true;
        sink.release(); // stop native writes FIRST
        await stream.close(); // then TERMINATE (best-effort on a dead device)
      },
    };
  }

  /** Issues a CMD_FRAME triggered-capture request on `stream`.
   *  Two-phase: `.accepted` resolves on ACK (queue position; rejects on
   *  REJ) independently of the returned promise, which resolves on FIN with
   *  the exposure-AVERAGED mirror voltage (converted to volts like
   *  `actuate()`) plus the FIN `frameId` and the MCU trigger/exposure
   *  timestamps for L/R pairing; `frameId` binds the voltage to the
   *  recorded frame. */
  frame(opts: {
    stream: number;
    cameras?: CameraName[] | number;
    pulse?: number;
    /** v2.0 trigger settle HOLD (µs) — the firmware holds the trigger this
     *  long after a stream SWITCH (mirror moved to this stream's target), then
     *  runs the normal exposure. Independent of `pulse` (NOT subtracted from
     *  exposure). Omitted/0 = fire immediately (pre-v2.0 behavior). */
    settle_time?: number;
  }): Promise<FrameOutcome> & { accepted: Promise<unknown> } {
    if (!this.device.connected) throw new Error("Controller not connected");
    if (!this.device.v2Capable)
      throw new Error(
        "frame requires v2-capable firmware (verifyVersion() has not confirmed compatibility)",
      );
    this.serialMeter.emit("packets");
    const req = this.device.get(Protocol.Command.Frame, opts as FrameArg);
    const accepted = req.accepted;
    const completed = (async (): Promise<FrameOutcome> => {
      const result = await req;
      return {
        frameId: result.frame_id,
        stream: result.stream,
        // Owner-applied trusted time (unified-time): raw MCU µs →
        // host-steady ns at THE decode boundary. No downstream correction.
        tTrigger: result.t_trigger * 1000n + this._clockOffsetNs,
        tExposure: result.t_exposure * 1000n + this._clockOffsetNs,
        left: {
          x: dac2volt(result.left[0] - result.left[1]),
          y: dac2volt(result.left[2] - result.left[3]),
        },
        right: {
          x: dac2volt(result.right[0] - result.right[1]),
          y: dac2volt(result.right[2] - result.right[3]),
        },
      };
    })();
    return Object.assign(completed, { accepted });
  }

  // --- Protocol v2.2.0: uploaded trajectories (MirrorLink) -----------------
  // spec: docs/spec/controller/serial-protocol.md#trajectory

  private readonly trajectoryIds = new Set<number>();
  private readonly trajectoryListeners = new Map<
    number,
    Set<(frame: TrajectoryFrameOutcome) => void>
  >();
  /** Retired table ids in their GRACE period (`trajectoryGraceUs`): id →
   *  host-steady ns deadline. Until then the id's pushes still reach the
   *  retiring handle's listener set (a marker capture in flight at the
   *  DELETE finishes later with that id) and the id is not allocated again. */
  private readonly trajectoryGrace = new Map<number, bigint>();
  private trajectoryPushBound = false;
  private readonly visitListeners = new Set<(packet: ArrayBuffer) => void>();

  visitTransport(): VisitTransport {
    const command = Protocol.Command.Visit;
    if (!command || !this.terminalTrajectoryCapable)
      throw new Error("Rolling visits require the visit transport and a compatible controller");
    this.bindTrajectoryPush();
    return {
      bias: this.trajectoryBiasVolts,
      dv: this.trajectoryVoltageLimit,
      estimatedNowUs: () => this.clockCalibrated ? Number(hostNsToMcuUs(hostNowNs(), this.clockOffsetNs)) : undefined,
      send: async packet => {
        if (!this.device.connected) throw new Error("Controller not connected");
        this.serialMeter.emit("packets");
        return this.device.set(command, packet);
      },
      subscribe: listener => {
        this.visitListeners.add(listener);
        return () => this.visitListeners.delete(listener);
      },
    };
  }

  /** Decode one SYN CMD_TRAJECTORY push like `frame()`'s FIN: volts, and MCU
   *  µs → trusted host-steady ns through the current clock offset. */
  decodeTrajectoryFrame(f: TrajectoryFrame): TrajectoryFrameOutcome {
    return {
      trajectoryId: f.id,
      marker: f.marker,
      cycle: f.cycle,
      status: f.status,
      frameId: f.result.frame_id,
      tTrigger: mcuUsToHostNs(f.result.t_trigger, this._clockOffsetNs),
      tExposure: mcuUsToHostNs(f.result.t_exposure, this._clockOffsetNs),
      left: decodeChannels(f.result.left),
      right: decodeChannels(f.result.right),
    };
  }

  private bindTrajectoryPush(): void {
    if (this.trajectoryPushBound) return;
    this.trajectoryPushBound = true;
    const receiveFrame = (f: TrajectoryFrame) => {
      // A push for an id in grace: expire it first if the deadline passed
      // (the routing goes with it — a straggler that late is nobody's).
      if (this.trajectoryGrace.has(f.id)) this.sweepTrajectoryGrace();
      const listeners = this.trajectoryListeners.get(f.id);
      if (!listeners || listeners.size === 0) return;
      const outcome = this.decodeTrajectoryFrame(f);
      for (const cb of listeners) {
        try {
          cb(outcome);
        } catch (error) {
          console.error("trajectory onFrame listener threw:", error);
        }
      }
    };
    const { Visit, TrajectoryFrame } = Protocol.Command;
    if (!Visit) return this.device.onPush(TrajectoryFrame, receiveFrame);
    this.device.onPush(Visit, packet => {
      if (!isVisitEvent(packet)) return receiveFrame(TrajectoryFrame(packet));
      for (const listener of this.visitListeners) listener(packet);
    });
  }

  /** Put the retired table `id` in grace for `graceUs`: its pushes keep
   *  reaching `listeners` (the retiring handle's set, possibly empty after a
   *  dispose — then they are swallowed) and it is not allocated until the
   *  deadline. `graceUs <= 0` unroutes at once. */
  private graceTrajectoryId(
    id: number,
    listeners: Set<(frame: TrajectoryFrameOutcome) => void>,
    graceUs: number,
  ): void {
    if (graceUs <= 0) {
      if (this.trajectoryListeners.get(id) === listeners)
        this.trajectoryListeners.delete(id);
      return;
    }
    this.trajectoryListeners.set(id, listeners);
    this.trajectoryGrace.set(
      id,
      hostNowNs() + BigInt(Math.ceil(graceUs)) * 1000n,
    );
  }

  /** Expire every grace entry whose deadline has passed (or every entry
   *  with a deadline at or before `upToNs`), unrouting its id. */
  private sweepTrajectoryGrace(upToNs: bigint = hostNowNs()): void {
    for (const [id, until] of this.trajectoryGrace) {
      if (until > upToNs) continue;
      this.trajectoryGrace.delete(id);
      // Only a not-yet-reallocated id can be in grace, so its routing is
      // still the retiring handle's.
      this.trajectoryListeners.delete(id);
    }
  }

  /** Reserve the lowest FREE table id — neither held by a handle nor in
   *  grace. When every id is taken but some are only in grace, wait for the
   *  earliest grace to run out (real time, so a frozen test clock cannot
   *  wedge it); throws at capacity otherwise. */
  private async allocTrajectoryId(): Promise<number> {
    for (;;) {
      this.sweepTrajectoryGrace();
      for (let candidate = 0; candidate < TRAJECTORY_MAX_TABLES; candidate++)
        if (
          !this.trajectoryIds.has(candidate) &&
          !this.trajectoryGrace.has(candidate)
        ) {
          this.trajectoryIds.add(candidate);
          return candidate;
        }
      if (this.trajectoryGrace.size === 0) throw new TrajectoryCapacityError();
      let earliest: bigint | null = null;
      for (const until of this.trajectoryGrace.values())
        if (earliest === null || until < earliest) earliest = until;
      const waitMs = Math.max(
        1,
        Math.ceil(Number(earliest! - hostNowNs()) / 1e6),
      );
      await new Promise((r) => setTimeout(r, waitMs));
      this.sweepTrajectoryGrace(earliest!);
    }
  }

  /** `set` with a synchronous throw (disconnected) turned into a rejection,
   *  so two writes can be issued back to back and settled together. */
  private sendTrajectory(arg: Record<string, unknown>): Promise<unknown> {
    try {
      return this.set(Protocol.Command.Trajectory, arg);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private requireTerminalCapability(spec: TrajectorySpec): void {
    if (spec.samples.at(-1)?.tOffsetUs === spec.periodUs && !this.terminalTrajectoryCapable)
      throw new Error("Terminal trajectory endpoint requires firmware >= 2.5.0");
  }

  /** BEGIN → DATA chunks (pipelined) → MARK → COMMIT of `spec` into the
   *  reserved table `id`. A failure DELETEs the partial table
   *  (best-effort) and rethrows; releasing the id is the caller's. */
  private async uploadTable(id: number, spec: TrajectorySpec): Promise<void> {
    const Trajectory = Protocol.Command.Trajectory;
    if ((spec.leftOnly || spec.rightOnly) && !this.v23Capable)
      throw new Error("Independent eye scanning requires firmware >= 2.3.0. Update the controller firmware to use separate scans.");
    if (spec.uniform && !this.uniformTrajectoryCapable)
      throw new Error("Uniform trajectory requires firmware >= 2.4.0");
    this.requireTerminalCapability(spec);
    try {
      await this.set(Trajectory, {
        op: spec.uniform ? "BEGIN_UNIFORM" : "BEGIN",
        id,
        sample_count: spec.samples.length,
        period: spec.periodUs,
        step: spec.step ?? false,
        ...(spec.leftOnly ? {left_only: true} : {}),
        ...(spec.rightOnly ? {right_only: true} : {}),
      });
      const chunks = chunkTrajectorySamples(spec.samples, spec.uniform ? TRAJECTORY_UNIFORM_CHUNK_SAMPLES : TRAJECTORY_CHUNK_SAMPLES);
      await pipelined(
        chunks.map(
          (chunk) => () =>
            this.set(Trajectory, {
              op: spec.uniform ? "DATA_UNIFORM" : "DATA",
              id,
              first_index: chunk.firstIndex,
              samples: chunk.samples.map((s) => spec.uniform ? {channels: channels(spec.leftOnly ? s.left : s.right, this.bias, this.dv)} : ({
                t_offset: s.tOffsetUs,
                left: channels(s.left, this.bias, this.dv),
                right: channels(s.right, this.bias, this.dv),
              })),
            }),
        ),
        TRAJECTORY_UPLOAD_WINDOW,
      );
      for (const [marker, m] of (spec.markers ?? []).entries())
        await this.set(Trajectory, {
          op: "MARK",
          id,
          marker,
          t_offset: m.tOffsetUs,
          cameras: m.cameras ?? ["L", "R"],
          pulse: m.pulseUs,
        });
      await this.set(Trajectory, { op: "COMMIT", id });
    } catch (error) {
      try {
        await this.sendTrajectory({ op: "DELETE", id });
      } catch {
        // best-effort cleanup on a dead/REJecting device
      }
      throw error;
    }
  }

  /**
   * Upload a periodic trajectory to the MCU (CMD_TRAJECTORY BEGIN → DATA
   * chunks → MARK → COMMIT, all ACK-backed; DATA pipelined
   * TRAJECTORY_UPLOAD_WINDOW deep). Positions are volts, converted with the
   * same `channels()` math as streams. The returned handle STARTs/STOPs the
   * MCU-side playback; its `onFrame` is fed by the per-marker SYN pushes.
   * Steady state: zero host→MCU bytes, one push per marker firing. Requires
   * firmware >= 2.2.0. A failed upload DELETEs the partial table.
   */
  async uploadTrajectory(spec: TrajectorySpec): Promise<TrajectoryHandle> {
    if (!this.device.connected) throw new Error("Controller not connected");
    if (!this.v22Capable)
      throw new Error(
        "uploadTrajectory requires firmware >= 2.2.0 (CMD_TRAJECTORY unavailable)",
      );
    validateTrajectorySpec(spec);
    this.requireTerminalCapability(spec);
    const id = await this.allocTrajectoryId();
    this.bindTrajectoryPush();
    try {
      await this.uploadTable(id, spec);
    } catch (error) {
      this.trajectoryIds.delete(id);
      throw error;
    }

    // STARTed at least once: only then can a marker capture of it still be in
    // flight when it is DELETEd (grace).
    let played = false;
    const listeners = new Set<(frame: TrajectoryFrameOutcome) => void>();
    this.trajectoryListeners.set(id, listeners);
    let disposed = false;
    // start / stop / dispose run one at a time, in call order.
    let tail: Promise<unknown> = Promise.resolve();
    const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
      const p = tail.then(() => fn());
      tail = p.catch(() => {});
      return p;
    };
    const live = (what: string) => {
      if (disposed) throw new Error(`Trajectory ${id} is disposed (${what})`);
    };

    return {
      id,
      start: async (atHostNs?: bigint, cycles = 0) => {
        live("start");
        return serialize(async () => {
          live("start");
          // Conservatively "played" from the write on (a lost ACK may still
          // have started it).
          played = true;
          await this.set(Protocol.Command.Trajectory, {
            op: "START",
            id,
            t_start:
              atHostNs === undefined
                ? 0n
                : hostNsToMcuUs(atHostNs, this._clockOffsetNs),
            cycles,
          });
        });
      },
      stop: async () => {
        live("stop");
        return serialize(async () => {
          live("stop");
          await this.set(Protocol.Command.Trajectory, { op: "STOP", id });
        });
      },
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await serialize(async () => {
          listeners.clear();
          // A capture in flight at the DELETE still pushes with this id, and
          // must not reach the id's next owner.
          this.graceTrajectoryId(id, listeners, played ? trajectoryGraceUs(spec) : 0);
          try {
            if (this.device.connected)
              await this.set(Protocol.Command.Trajectory, { op: "DELETE", id });
          } finally {
            this.trajectoryIds.delete(id);
          }
        });
      },
      onFrame: (cb) => {
        live("onFrame");
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
    };
  }
}

/** Runs `tasks` with at most `window` in flight (issue order preserved — each
 *  task's serial write happens when it starts); rejects with the first error
 *  once the in-flight tasks settle, starting no new ones after it. */
async function pipelined(
  tasks: ReadonlyArray<() => Promise<unknown>>,
  window: number,
): Promise<void> {
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed && next < tasks.length) {
      const task = tasks[next++];
      try {
        await task();
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(window, tasks.length) }, worker),
  );
  if (failed) throw firstError;
}

// --- Shared device handle ------------------------------------------------
// The controller session connects/owns the serial device, but orchestrator
// control loops (e.g. the tracking session) must actuate the *same* device.
// This module-level holder is that single point of truth; the session sets it
// on connect and clears it on disconnect.
let active: Controller | null = null;
export const activeController = (): Controller | null => active;
export const setActiveController = (c: Controller | null): void => {
  active = c;
};
