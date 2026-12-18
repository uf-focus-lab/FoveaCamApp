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
  ControllerState,
  FirmwareVersion,
  CaptureArg,
  MirrorSink,
} from "core/Controller";
import type { TrajectoryFrame, TrajectoryStatus } from "core/Controller"; // v2.2.0
import { SerialPort } from "serialport";
import { isVisitEvent, type VisitTransport } from "./visit-controller.js";
import {
  origin,
  type Pos,
} from "@lib/controller-codec";
import { registerWorkload, type WorkloadHandle } from "./metering.js";
import { hostNowNs } from "./time-align.js";
import { pipeline } from "./upload-pipeline.js";
import { report } from "./diagnostics.js";
import { REPLY_TIMEOUT_MS } from "./actuation.js";
import { trajectoryGraceUs } from "./trajectory-grace.js";

type PortInfo = Awaited<ReturnType<typeof SerialPort.list>>[number];

const { channels, encode: volt2dac, decode: dac2volt } = Protocol.Volt;
const BASELINE_LPF_HZ = Protocol.Limits.LPF_HZ;
export const STREAM_MIN_UPDATE_INTERVAL_MS = 0.2;
export const TRAJECTORY_CHUNK_SAMPLES = Protocol.Limits.CHUNK_SAMPLES;
export const TRAJECTORY_MAX_TABLES = Protocol.Limits.TABLES;
export const TRAJECTORY_MAX_SAMPLES = Protocol.Limits.TABLE_SAMPLES;
export const TRAJECTORY_MAX_UNIFORM_SAMPLES = Protocol.Limits.UNIFORM_SAMPLES;
export const TRAJECTORY_MAX_CUBIC_SAMPLES = Protocol.Limits.CUBIC_SAMPLES;
export const TRAJECTORY_UNIFORM_CHUNK_SAMPLES = Protocol.Limits.UNIFORM_CHUNK_SAMPLES;
export const TRAJECTORY_MAX_MARKERS = Protocol.Limits.MARKERS;
const LEASE_INTERVAL_MS = Protocol.Limits.LEASE_US / 4000;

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

/** One trajectory record. Positions are in volts. See `TrajectorySpec.cubic`
 *  for the control-point layout. */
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
   * all other offsets lie in [0, periodUs). Uniform tables exclude periodUs.
   * Cubic tables repeat each interior segment boundary. */
  samples: TrajectorySample[];
  periodUs: number;
  /** Up to TRAJECTORY_MAX_MARKERS. */
  markers?: TrajectoryMarker[];
  /** Hold each sample until the next instead of linear interpolation. */
  step?: boolean;
  /** Compact per-eye rounded uniform grid; requires firmware >= 2.4.0. */
  uniform?: boolean;
  /** Timestamped cubic Bézier segments for the selected eye. Each consecutive
   *  pair is {startUs, P0, P1}, {endUs, P2, P3}, in `tOffsetUs`, `left`, and
   *  `right` field order regardless of eye. Covers [0, periodUs] continuously. */
  cubic?: boolean;
  /** Independent eye lane. Select exactly one. */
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
  trim?(cycle: number, delayNs: number): Promise<void>;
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

function validateCubicSegments(samples: TrajectorySample[], periodUs: number): void {
  if (samples.length > TRAJECTORY_MAX_CUBIC_SAMPLES)
    throw new Error(`Cubic trajectory holds at most ${TRAJECTORY_MAX_CUBIC_SAMPLES} records per eye`);
  if (samples.length < 2 || samples.length % 2 !== 0)
    throw new Error("Cubic trajectory requires pairs of records");
  if (samples[0].tOffsetUs !== 0 || samples[samples.length - 1].tOffsetUs !== periodUs)
    throw new Error("Cubic trajectory must span phase zero to periodUs");
  for (let i = 0; i < samples.length; i += 2) {
    const start = samples[i];
    const end = samples[i + 1];
    const next = samples[(i + 2) % samples.length];
    if (!Number.isInteger(start.tOffsetUs) || !Number.isInteger(end.tOffsetUs) ||
        start.tOffsetUs < 0 || end.tOffsetUs > periodUs || start.tOffsetUs >= end.tOffsetUs)
      throw new Error(`Cubic segment ${i / 2}: expected a positive integer duration within the period`);
    if (i + 2 < samples.length && end.tOffsetUs !== next.tOffsetUs)
      throw new Error(`Cubic segment ${i / 2}: segment times must be contiguous`);
    if (![start.left, start.right, end.left, end.right].every(
      p => Number.isFinite(p.x) && Number.isFinite(p.y),
    ))
      throw new Error(`Cubic segment ${i / 2}: control points must be finite`);
    if (!samePos(end.right, next.left))
      throw new Error(`Cubic segment ${i / 2}: endpoint must match the following start, including wrap`);
  }
}

/** Host-side validation of a trajectory spec against the firmware limits —
 *  throws a descriptive Error, so a bad spec never reaches the wire. */
export function validateTrajectorySpec(spec: TrajectorySpec): void {
  const { samples, periodUs, markers = [] } = spec;
  if (!!spec.leftOnly === !!spec.rightOnly) throw new Error("Choose exactly one trajectory eye");
  if (!Number.isInteger(periodUs) || periodUs <= 0 || periodUs > 0xffffffff)
    throw new Error("periodUs must be a positive integer (µs)");
  if (samples.length === 0)
    throw new Error("a trajectory needs at least one sample");
  if (samples.length > TRAJECTORY_MAX_SAMPLES)
    throw new Error(
      `a trajectory holds at most ${TRAJECTORY_MAX_SAMPLES} samples`,
    );
  if (spec.cubic && (spec.uniform || spec.step))
    throw new Error("Cubic trajectories require timestamped, non-step playback");
  if (spec.uniform) {
    if (samples.length > TRAJECTORY_MAX_UNIFORM_SAMPLES) throw new Error("Uniform trajectory holds at most 2048 samples per eye");
    if (periodUs < samples.length) throw new Error("Uniform grid timestamps must be unique (period >= count)");
  }
  if (spec.cubic) validateCubicSegments(samples, periodUs);
  else samples.forEach((s, i) => {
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

export interface NativeMirrorSinkHandle {
  readonly sink: MirrorSink;
  close(): void;
}

/** `Controller.frame()`'s decoded result — DAC channels converted to volts,
 *  matching `actuate()`'s existing convention. Distinct from core's raw
 *  `FrameResult` (`core/Controller`), which is in wire units. */
export interface FrameOutcome {
  /** Stable per-capture frame identity (FIN `frame_id`) — binds this
   *  outcome to the exact camera frame it produced, for downstream recorder
   *  metadata. */
  frameId: number;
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
  private firmwareVersion: FirmwareVersion | null = null;
  private _pos: { left: Pos; right: Pos } = origin;
  private readonly poseGate = new StreamUpdateGate(origin, () => this.streamMinIntervalMs);
  private poseWrites = 0;
  private hasPose = false;
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private _state: ControllerState | null = null;
  private onSafetyStop?: () => void;
  private onLinkClosed?: (reason: string) => void;
  private released = false;
  private leaseInhibited = false;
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
      this.firmwareVersion = await this.withReplyDeadline(device.verifyVersion());
      this._state = await this.readState();
      this._enabled = this._state.enabled;
      device.onPush(Protocol.System.State, state => this.applyState(state, true));
      device.onClosed(reason => {
        this.stopLease();
        this.onLinkClosed?.(reason);
      });
      // A surviving MCU can still be enabled within its lease. Confirm the
      // disable before changing its voltage envelope or LPF.
      await this.withReplyDeadline(this.disable());
      await this.withReplyDeadline(Promise.all([
        this.setBias(bias),
        this.setLPF(lpf),
        this.setLogLevel(log_level),
      ]));
    })();
  }

  get connected() {
    return this.device.connected;
  }
  /** `cb` runs once if the serial link drops (unplug, hangup, read error). */
  onClosed(cb: (reason: string) => void): void {
    this.onLinkClosed = cb;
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
  async visitSettings() {
    const lpf = Number(await this.get<number>(Protocol.Config.LPF));
    return { firmware: this.firmwareVersion, bias: this.bias, dv: this.dv, lpf };
  }
  /** Cumulative serial byte/packet counters — the caller derives rates by
   *  diffing successive samples, same pattern as `streamSnapshot()`'s Hz. */
  get stats() {
    return this.device.stats;
  }

  /** Serial profiler row for the single host pose. */
  streamSnapshot(intervalSec: number) {
    const result = this.hasPose ? [{ id: 0, hz: this.poseWrites / intervalSec, ...this._pos }] : [];
    this.poseWrites = 0;
    return result;
  }

  get state(): ControllerState | null {
    return this._state;
  }

  onDisarmed(cb: () => void): void {
    this.onSafetyStop = cb;
  }

  private applyState(state: ControllerState, autonomous = false): void {
    this._state = state;
    if (!state.enabled && this._enabled && (autonomous || !this.leaseInhibited)) {
      this._enabled = false;
      this.clearPose();
      this.clearTrajectories();
      this.stopLease();
      this.leaseInhibited = true;
      this.onSafetyStop?.();
    }
  }

  private clearPose(): void {
    this._pos = origin;
    this.poseGate.forgetLast();
    this.hasPose = false;
    this.poseWrites = 0;
  }

  private readState(): Promise<ControllerState> {
    return this.withReplyDeadline(this.get<ControllerState>(Protocol.System.State));
  }

  private async withReplyDeadline<T>(request: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        request,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Controller did not respond")), REPLY_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private stopLease(): void {
    if (this.leaseTimer !== null) clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
  }

  private scheduleLease(): void {
    this.stopLease();
    if (this.released || !this._enabled || !this.connected || this.leaseInhibited) return;
    const generation = this.enableGeneration;
    this.leaseTimer = setTimeout(() => {
      this.leaseTimer = null;
      void Promise.resolve().then(() => this.readState()).then(state => {
        if (this.released || generation !== this.enableGeneration) return;
        this.applyState(state);
        this.scheduleLease();
      }).catch(error => {
        if (this.released || generation !== this.enableGeneration) return;
        this.leaseInhibited = true;
        report("controller", `Mirror lease renewal failed: ${String(error)}`);
        if (this.onSafetyStop) this.onSafetyStop();
        else void this.disable().catch(() => {});
      });
    }, LEASE_INTERVAL_MS);
    this.leaseTimer.unref?.();
  }

  release(): void {
    this.released = true;
    this.stopLease();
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
    this.stopLease();
    const sent = this.set(Protocol.System.Enable, true);
    this._enabled = true;
    this.enableGeneration++;
    const generation = this.enableGeneration;
    await sent;
    if (this._enabled && generation === this.enableGeneration) {
      this.leaseInhibited = false;
      this.scheduleLease();
    }
  }
  /** A late DISABLE reply leaves output possibly on when an ENABLE was sent
   *  after that DISABLE. */
  async disable() {
    this.leaseInhibited = true;
    this.stopLease();
    const generation = this.enableGeneration;
    await this.set(Protocol.System.Enable, false);
    if (generation !== this.enableGeneration) return;
    this._enabled = false;
    if (this._state) this._state = { ...this._state, enabled: false, owner: 0, run: 0 };
    this.clearPose();
    this.clearTrajectories();
  }

  async recoverMems(): Promise<void> {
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

  async actuate(pos: { left?: Pos; right?: Pos }) {
    if (!this.enabled || this.leaseInhibited) throw new Error("Mirror output is disabled");
    const generation = this.enableGeneration;
    this.serialMeter.emit("packets");
    const { left, right } = await this.serialMeter.measure(() =>
      this.device.set(Protocol.Command.Pose, this.encodePose(pos)),
    );
    const applied = { left: decodeChannels(left), right: decodeChannels(right) };
    if (this.enabled && generation === this.enableGeneration) this._pos = applied;
    return applied;
  }

  private encodePose(pos: { left?: Pos; right?: Pos }) {
    return {
      left: channels(pos.left ?? this._pos.left, this.bias, this.dv),
      right: channels(pos.right ?? this._pos.right, this.bias, this.dv),
    };
  }

  predictVolts(pos: { left?: Pos; right?: Pos }): { left: Pos; right: Pos } {
    const encoded = this.encodePose(pos);
    return { left: decodeChannels(encoded.left), right: decodeChannels(encoded.right) };
  }

  /** Send a high-rate pose with sequence zero, subject to the serial gate. */
  updatePose(pos: { left: Pos; right: Pos }, force = false): boolean {
    if (!this.enabled || !this.connected || this.leaseInhibited) return false;
    if (force) this.poseGate.force(pos);
    else if (!this.poseGate.accept(pos)) return false;
    try {
      const encoded = this.encodePose(pos);
      this.device.fireAndForget(Protocol.Command.Pose, encoded);
      this._pos = { left: decodeChannels(encoded.left), right: decodeChannels(encoded.right) };
      this.poseWrites++;
      this.hasPose = true;
    } catch {
      this.poseGate.forgetLast();
      return false;
    }
    this.serialMeter.emit("packets");
    return true;
  }

  async createNativeMirrorSink(
    pos: { left: Pos; right: Pos },
    nodeId = "controller",
  ): Promise<NativeMirrorSinkHandle> {
    await this.actuate(pos);
    const sink = createMirrorSink(this.device, { bias: this.bias, dv: this.dv, nodeId });
    sink.setGovernor({
      minIntervalUs: Math.round(this.streamMinIntervalMs * 1000),
    });
    return { sink, close: () => sink.release() };
  }

  capture(opts: CaptureArg): Promise<FrameOutcome> & { accepted: Promise<unknown> } {
    if (!this.device.connected) throw new Error("Controller not connected");
    this.serialMeter.emit("packets");
    const req = this.device.set(Protocol.Command.Capture, opts);
    const completed = req.then(result => ({
      frameId: result.frame_id,
      tTrigger: mcuUsToHostNs(result.t_trigger, this._clockOffsetNs),
      tExposure: mcuUsToHostNs(result.t_exposure, this._clockOffsetNs),
      left: decodeChannels(result.left),
      right: decodeChannels(result.right),
    }));
    return Object.assign(completed, { accepted: req.accepted });
  }

  // --- Protocol v2.2.0: uploaded trajectories (MirrorLink) -----------------
  // spec: docs/spec/controller/serial-protocol.md#trajectory

  private trajectoryEpoch = 0;

  private clearTrajectories(): void {
    this.trajectoryEpoch++;
    this.trajectoryIds.clear();
    this.trajectoryListeners.clear();
    this.trajectoryGrace.clear();
  }

  private requireTrajectoryEpoch(epoch: number): void {
    if (epoch !== this.trajectoryEpoch)
      throw new Error("Controller disarmed and cleared the trajectory table");
  }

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
  private async allocTrajectoryId(epoch: number): Promise<number> {
    for (;;) {
      this.requireTrajectoryEpoch(epoch);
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
      this.requireTrajectoryEpoch(epoch);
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

  /** BEGIN → DATA chunks (pipelined) → MARK → COMMIT of `spec` into the
   *  reserved table `id`. A failure DELETEs the partial table
   *  (best-effort) and rethrows; releasing the id is the caller's. */
  private async uploadTable(id: number, spec: TrajectorySpec, epoch: number): Promise<void> {
    const send = (arg: Record<string, unknown>) => {
      this.requireTrajectoryEpoch(epoch);
      return this.sendTrajectory(arg);
    };
    try {
      await send({
        op: spec.uniform ? "BEGIN_UNIFORM" : "BEGIN",
        id,
        sample_count: spec.samples.length,
        period: spec.periodUs,
        step: spec.step ?? false,
        ...(spec.cubic ? { cubic: true } : {}),
        ...(spec.leftOnly ? {left_only: true} : {}),
        ...(spec.rightOnly ? {right_only: true} : {}),
      });
      const chunks = chunkTrajectorySamples(spec.samples, spec.uniform ? TRAJECTORY_UNIFORM_CHUNK_SAMPLES : TRAJECTORY_CHUNK_SAMPLES);
      await pipeline(
        chunks.map(
          (chunk) => () =>
            send({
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
        task => task(),
      );
      for (const [marker, m] of (spec.markers ?? []).entries())
        await send({
          op: "MARK",
          id,
          marker,
          t_offset: m.tOffsetUs,
          cameras: m.cameras ?? ["L", "R"],
          pulse: m.pulseUs,
        });
      await send({ op: "COMMIT", id });
    } catch (error) {
      try {
        await send({ op: "DELETE", id });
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
   * Steady state: zero host→MCU trajectory bytes, one push per marker firing.
   * A failed upload DELETEs the partial table.
   */
  async uploadTrajectory(spec: TrajectorySpec): Promise<TrajectoryHandle> {
    if (!this.device.connected) throw new Error("Controller not connected");
    validateTrajectorySpec(spec);
    const epoch = this.trajectoryEpoch;
    const id = await this.allocTrajectoryId(epoch);
    this.bindTrajectoryPush();
    try {
      await this.uploadTable(id, spec, epoch);
      this.requireTrajectoryEpoch(epoch);
    } catch (error) {
      if (epoch === this.trajectoryEpoch) this.trajectoryIds.delete(id);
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
      this.requireTrajectoryEpoch(epoch);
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
      trim: (cycle, delayNs) => serialize(async () => {
        live("trim");
        if (!spec.cubic || !Number.isInteger(cycle) || cycle < 0 || cycle > 0xffffffff ||
            !Number.isInteger(delayNs) || Math.abs(delayNs) > Protocol.Limits.TRIM_MAX_NS)
          throw new RangeError("Invalid raster timing correction");
        await this.set(Protocol.Command.Trajectory, { op: "TRIM", id, cycle, delay_ns: delayNs });
      }),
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
          if (epoch !== this.trajectoryEpoch) return;
          // A capture in flight at the DELETE still pushes with this id, and
          // must not reach the id's next owner.
          this.graceTrajectoryId(id, listeners, played ? trajectoryGraceUs(spec) : 0);
          try {
            if (this.device.connected)
              await this.set(Protocol.Command.Trajectory, { op: "DELETE", id });
          } finally {
            if (epoch === this.trajectoryEpoch) this.trajectoryIds.delete(id);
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
