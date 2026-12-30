// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The motion node: one long-lived singleton holding the native motion stream of
// the connected controller. Sessions move the mirrors through a lease that owns
// one or both eyes; the arbiter alone decides whether the drivers are on.
// spec: docs/spec/orchestration/controller.md#motion-node

import { createRequire } from "node:module";
import type {
  Calibration,
  CameraName,
  Eye,
  EyePose,
  ExposeRequest,
  ExposureRecord,
  Laps,
  Motion,
  MotionFault,
  MotionProbe,
  Options,
  Pose,
  ScanProgram,
  ScanPhase,
  ScanResult,
  ScanTiming,
  Shortfall,
  Target,
  Track,
  TrackSource,
  Vec2,
  Visit,
  VisitsOptions,
} from "core/Motion";
import type { InPort } from "core/types";
import type { Profile } from "core/Controller";
import type { Controller, ProfileGrant } from "./controller.js";
import { ActuationArbiter, type ActuationLease } from "./actuation.js";
import { nodeId } from "@lib/orchestrator/graph-contract.js";
import type { StreamType } from "@lib/orchestrator/graph-contract.js";
import type { WorkloadSnapshot } from "@lib/orchestrator/stats.js";
import { applyGraph, type Input } from "./graph.js";
import { normalizeProbeRow, registerNativeProbe } from "./native-probes.js";
import { report } from "./diagnostics.js";
import { DEFAULT_SCAN_LAPS } from "@lib/config-schema";
import { identityCalibration } from "@lib/motion-calibration";

export type Lane = "L" | "R";
const LANES: readonly Lane[] = ["L", "R"];

const IDENTITY_CALIBRATION: Calibration = identityCalibration();
/** Exposure records name calibrations that may already have been replaced;
 *  the node keeps the latest few for recordings. */
const APPLIED_CALIBRATIONS = 16;

/** A fault outside the planner: the drivers may not be energized (`refused`),
 *  were switched off (`halted`), or the controller is gone (`closed`). */
export type ActuationRefusal = {
  source: "actuation";
  kind: "refused" | "halted" | "closed";
  detail: string;
};

export type LeaseFault = MotionFault | ActuationRefusal;

/** The fault cleared every program: both eyes stand until a command names them. */
export function endsPrograms({ source, kind }: LeaseFault): boolean {
  return source === "actuation" ? kind !== "refused" : source === "planner" && (kind === "closed" || kind === "hostStale");
}
/** The kind of a stop the planner made by itself. A closed stream is the lost link. */
export function plannerStop(fault: LeaseFault): string | null {
  return fault.source === "planner" && fault.kind !== "closed" && endsPrograms(fault) ? fault.kind : null;
}
export type LaneLimits = MotionProbe["lanes"][number]["limits"];

type ProbeMaxima = {
  planning: Pick<MotionProbe["planning"], "maxUs" | "prepareMaxUs" | "trialMaxUs">;
  controller: Pick<MotionProbe["controller"], "maxLoopGapUs" | "tickJitterUs" | "maxLateWriteUs" | "envelopePeak">;
} | null;

function foldMaxima(into: ProbeMaxima, { planning: p, controller: c }: MotionProbe): ProbeMaxima {
  return {
    planning: {
      maxUs: Math.max(into?.planning.maxUs ?? 0, p.maxUs),
      prepareMaxUs: Math.max(into?.planning.prepareMaxUs ?? 0, p.prepareMaxUs),
      trialMaxUs: Math.max(into?.planning.trialMaxUs ?? 0, p.trialMaxUs),
    },
    controller: {
      maxLoopGapUs: Math.max(into?.controller.maxLoopGapUs ?? 0, c.maxLoopGapUs),
      tickJitterUs: Math.max(into?.controller.tickJitterUs ?? 0, c.tickJitterUs),
      maxLateWriteUs: Math.max(into?.controller.maxLateWriteUs ?? 0, c.maxLateWriteUs),
      envelopePeak: [0, 1].map(i => Math.max(into?.controller.envelopePeak[i] ?? 0, c.envelopePeak[i])) as [number, number],
    },
  };
}

function withoutMaxima(probe: MotionProbe): MotionProbe {
  return { ...probe, planning: { ...probe.planning, maxUs: 0, prepareMaxUs: 0, trialMaxUs: 0 },
    controller: { ...probe.controller, maxLoopGapUs: 0, tickJitterUs: 0, maxLateWriteUs: 0, envelopePeak: [0, 0] } };
}

/** A native brick feeding one track into the motion thread without JS: its
 *  `motion_out` port, or the port itself. */
export type NativeTrackSource = TrackSource;

/** A native link between the motion stream and the graph node `sink`. */
type NodeLink =
  | { kind: "exposures"; camera: CameraName; sink: string; unlink: (() => void) | null }
  | { kind: "pose"; eye: Lane; sink: string; unlink: (() => void) | null }
  | { kind: "setpoint"; eye: Lane; sink: string; unlink: (() => void) | null };

/** How the node opens the native stream (core/Motion `open`), injectable. */
export type MotionOpener = (controller: Controller, options?: Options) => Motion;

export interface AcquireOptions {
  /** Default both. */
  eyes?: Lane | "both";
  /** Graph node feeding the controller node, drawn as an edge. */
  from?: string;
  type?: StreamType;
  /** Asks for the baseline profile when this lease switches the drivers on. */
  profile?: "baseline";
}

/** A session's hold on the motion node: exclusive per eye, from acquire to
 *  release. Every command returns at once; the native thread plans and streams.
 *  @remarks spec: docs/spec/orchestration/controller.md#motion-lease */
export interface MotionLease {
  readonly owner: string;
  readonly eyes: readonly Lane[];
  /** Every eye of the lease stands: the drivers went off or the planner stopped by itself, and no command named one since. */
  readonly halted: boolean;
  /** While `halted`: the kind of the planner's own stop; null when the drivers went off. */
  readonly stoppedBy: string | null;
  /** Of `eye`, what a send reaches: the eyes that do not stand. */
  moving(eye: Eye): readonly Lane[];
  /** A command names `eye`. Returns the eyes it woke; none while the output is off. */
  wake(eye: Eye): readonly Lane[];
  /** Resolves once the drivers are on; rejects when they may not be. Commands
   *  ask for it themselves and report a refusal through `onFault`. */
  energize(): Promise<void>;
  /** Steering, geometry, limits and mirror model of the motion thread. Only a
   *  lease that holds both eyes may change it. */
  setCalibration(calibration: Calibration): void;
  /** Each camera's shortest time from close to next open, kept across
   *  reconnects until the last lease is released. */
  setReadout(readoutUs: Partial<Record<CameraName, number>>): void;
  /** Sends the target to the eyes that do not stand, and returns them; a direction goes to both or to none.
   *  A still target past an eye's edge is flown at the edge (`shortfall`).
   *  Throws with a PlannerFault `code` and `lane` for a target that is not finite
   *  or a track out of range; a refused request leaves the running program and
   *  the drivers as they were. */
  follow(eye: Eye, target: Target): readonly Lane[];
  /** How far short of its still target each eye is flown now, command volts asked less flown per axis: **another profile
   *  or calibration changes it without a command.** Zero inside the edge, without such a target, and for an eye that stands. */
  readonly shortfall: Shortfall;
  /** Gets `shortfall` at each command, stop, profile or calibration that changes it, from zero on; zero at the release. */
  onShortfall(cb: (volts: Shortfall) => void): () => void;
  /** For whoever hears that a stream took a driving node's setpoint: only the stream sees one, so nothing else tells `onShortfall`. */
  judge(): void;
  /** Rejects with a PlannerFault `code` when refused from rest, or "Superseded" when a newer command of its eyes, a halt (**also when an eye stands**) or a release
   *  came while it was searched for; returns the planned timing of each requested eye. */
  scan(eye: Eye, program: ScanProgram, options?: ScanPhase): Promise<ScanResult>;
  /** Finds what `scan` draws of `program` off this thread, up to seconds for a scan past the caps; `scan` then starts within the call. */
  prepareScan(eye: Eye, program: ScanProgram): Promise<boolean>;
  /** Rejects like scan, with the offending visit's `index`. */
  visits(list: Visit[], options?: VisitsOptions): Promise<void>;
  /** Finds what `visits` draws of `list` off this thread; `visits` then starts within the call. */
  prepareVisits(list: Visit[], options?: VisitsOptions): Promise<boolean>;
  /** Each lane's range and slew in the active profile; null without a stream. */
  limits(): Record<Lane, LaneLimits> | null;
  /** Largest |command| on either axis of each lane's accepted program, volts, with that program's revision; null when released. */
  commandPeaks(): Record<Lane, { volts: number; revision: number }> | null;
  /** One-off or repeating; returns the request ID carried by its exposure records. */
  expose(request: TimedExposure): number;
  /** Stops one of the lease's requests; triggers not yet on the controller are dropped. */
  cancelExposure(requestId: number): void;
  /** Returns the update ID carried by exposure records. */
  setTrack(id: number, track: Track): number;
  dropTrack(id: number): void;
  /** Sends every fired exposure of `camera` to a native brick (its pipe ID); re-linked on every reconnect. */
  linkExposures(camera: CameraName, sink: string): () => void;
  /** Lets a homography undistort brick (its pipe ID) read the modelled mirror pose of `eye` at each frame's time; re-linked on every reconnect. Unlink before the brick detaches. */
  linkPose(eye: Lane, sink: string): () => void;
  /** Lets the native node `source` (a `mirror-out`) aim the eye, sample by sample
   *  as `follow` would; re-linked on every reconnect. A halt or a hold of the eye
   *  ends it for good: drive again to go on. An eye that stands is not linked. */
  drive(eye: Lane, source: string): () => void;
  /** Lets a native brick feed track `id`; re-linked on every reconnect. */
  attachTrackSource(id: number, source: NativeTrackSource): () => void;
  /** Brakes the lease's eyes (default all of them) to rest; the other owner's eye keeps moving. */
  halt(eye?: Eye): void;
  /** Stops the eyes on their current pose as a planned stop; exposures go on. */
  hold(eye: Eye): void;
  /** Commanded and modelled mirror pose at a host time. */
  poseAt(hostNs: bigint | number): Pose | null;
  /** Records touching the lease's eyes or its own requests. */
  onExposure(cb: (record: ExposureRecord) => void): () => void;
  /** Faults on the lease's lanes, lane-free faults, and actuation refusals. */
  onFault(cb: (fault: LeaseFault) => void): () => void;
  /** Rests the eyes, drops the lease's tracks and ends its actuation lease. */
  release(): Promise<void>;
}

/** A single exposure names its time: one opening at once would be late by the time it is scheduled. */
export type TimedExposure = ExposeRequest & ({ atNs: bigint | number } | { everyUs: number });

/** One eye's side of a pose. */
export function eyePose(pose: Pose | null | undefined, eye: Lane): EyePose | null {
  return (eye === "L" ? pose?.left : pose?.right) ?? null;
}

/** The eye's modelled mirror volts; the command's without a mirror model. */
export function modelledVolts(pose: Pose | null | undefined, eye: Lane): Vec2 | null {
  const side = eyePose(pose, eye);
  return side ? side.mirror?.volts ?? side.volts : null;
}

/** The eye's modelled mirror angles; the command's without a mirror model,
 *  null for an identity eye. */
export function modelledAngles(pose: Pose | null | undefined, eye: Lane): Vec2 | null {
  const side = eyePose(pose, eye);
  return side?.mirror?.angles ?? side?.angles ?? null;
}

const PROBE_CACHE_MS = 200;
const CAMERA_EYE: Record<string, Lane | undefined> = { L: "L", R: "R" };

function profileOf(grant: ProfileGrant): "lifted" | "baseline" {
  return grant.profile === "lifted" ? "lifted" : "baseline";
}

function eyesOf(eye: Eye): Lane[] {
  return eye === "both" ? [...LANES] : [eye];
}

/** One eye's part of a pair [left, right]; null for a direction, which only both eyes can take. */
function partOf(target: Target, eye: Lane): Target | null {
  const of = LANES.indexOf(eye);
  if ("volts" in target && Array.isArray(target.volts)) return { volts: target.volts[of]! };
  if ("angles" in target && Array.isArray(target.angles)) return { angles: target.angles[of]! };
  return null;
}

function defaultOpener(): MotionOpener {
  const require = createRequire(import.meta.url);
  return (controller, options) =>
    (require("core/Motion") as typeof import("core/Motion")).open(controller.device, options);
}

export class MotionNode {
  private controller: Controller | null = null;
  private motion: Motion | null = null;
  private readonly arbiter = new ActuationArbiter();
  private readonly leases = new Set<MotionLeaseImpl>();
  private readonly eyeOwner: Record<Lane, MotionLeaseImpl | null> = { L: null, R: null };
  /** **An eye stands from a halt until a command names it.** Every time the drivers go off is a halt, and so is
   *  a stop of the planner's own, whose kind is kept with the eye (null: the drivers). */
  private readonly standing = new Map<Lane, string | null>();
  private readonly trackOwner = new Map<number, MotionLeaseImpl>();
  private readonly exposureListeners = new Set<(record: ExposureRecord) => void>();
  private readonly faultListeners = new Set<(fault: LeaseFault) => void>();
  private calibration: Calibration = IDENTITY_CALIBRATION;
  private readonly recordSinks = new Map<InPort<ExposureRecord>, (() => void) | null>();
  private readonly calibrationListeners = new Set<(calibration: Calibration) => void>();
  private readout: Partial<Record<CameraName, number>> = {};
  private readonly applied = new Map<string, Calibration>();
  /** The last planner fault: its PlannerFault name for a plan fault, else its
   *  kind; null since the controller connected. */
  lastPlannerFault: string | null = null;
  private unsubscribeGrant: (() => void) | null = null;
  private probeCache: { at: number; probe: MotionProbe } | null = null;
  /** Per-read maxima each named reader has not taken yet. */
  private readonly unread = new Map<string, ProbeMaxima>();
  private readonly open: MotionOpener;
  private readonly options: Options | undefined;
  private scanLaps: Laps = DEFAULT_SCAN_LAPS;

  private inputs: Input[] = [];
  private readonly unregisterProbe: () => void;

  constructor(opts: { open?: MotionOpener; options?: Options } = {}) {
    this.open = opts.open ?? defaultOpener();
    this.options = opts.options;
    this.draw();
    this.unregisterProbe = registerNativeProbe((): Record<string, WorkloadSnapshot> => {
      const probe = this.motion ? this.probe() : null;
      if (!probe) return {};
      const { loop, exposureRecordsDropped: lost } = probe, { total, ...drops } = normalizeProbeRow(loop as unknown as WorkloadSnapshot).drops;
      return { [nodeId.controller()]: { ...loop as unknown as WorkloadSnapshot,
        drops: { ...drops, total: total + lost, byReason: { ...drops.byReason, ...(lost && { "exposure records": lost }) } } } };
    });
  }

  private draw(): void {
    applyGraph(nodeId.controller(), { services: { [nodeId.controller()]: { kind: "controller", inputs: this.inputs } } });
  }

  // --- controller binding ------------------------------------------------------

  /** Opens the motion stream on a freshly connected controller. */
  bindController(c: Controller): void {
    this.closeMotion();
    this.controller = c;
    this.lastPlannerFault = null;
    this.arbiter.bind(c);
    const motion = this.open(c, { ...this.options, laps: this.scanLaps });
    this.motion = motion;
    motion.onExposure(record => this.exposureListeners.forEach(cb => cb(record)));
    motion.onFault(fault => {
      if (fault.kind === "refused" || (fault.source === "planner" && fault.kind !== "clockSettling")) this.lastPlannerFault = fault.detail || fault.kind;
      if (endsPrograms(fault)) this.stand(plannerStop(fault));
      if (plannerStop(fault)) motion.halt(); // nothing sent before this fault arrived may fly on
      this.judge(); // the planner may have stopped an eye by itself
      this.faultListeners.forEach(cb => cb(fault));
    });
    motion.setProfile(profileOf(c.grant));
    motion.setCalibration(this.calibration);
    motion.setReadout(this.readout);
    this.unsubscribeGrant = c.onGrant(grant => {
      this.motion?.setProfile(profileOf(grant));
      this.judge();
    });
    for (const lease of this.leases) lease.linkSources(motion);
    for (const sink of this.recordSinks.keys()) this.recordSinks.set(sink, motion.linkRecords(sink));
  }

  /** Who plays the laps of a settled scan; a live stream changes at a lap's end. */
  get laps(): Laps { return this.scanLaps; }
  setLaps(laps: Laps): void {
    if (laps === this.scanLaps) return;
    this.scanLaps = laps;
    this.motion?.setLaps(laps);
  }

  /** Disables the drivers, then closes the motion stream. True when the
   *  disable was acknowledged or the device was known to be off. */
  async unbindController(): Promise<boolean> {
    const off = await this.arbiter.unbind();
    this.closeMotion();
    this.controller = null;
    return off;
  }

  private closeMotion(): void {
    const motion = this.motion;
    if (!motion) return;
    this.motion = null;
    this.probeCache = null;
    this.unread.clear();
    this.unsubscribeGrant?.();
    this.unsubscribeGrant = null;
    for (const lease of this.leases) lease.unlinkSources();
    for (const [sink, unlink] of this.recordSinks) {
      unlink?.();
      this.recordSinks.set(sink, null);
    }
    try {
      motion.onExposure(null);
      motion.onFault(null);
      motion.close();
    } catch (error) {
      report("motion", `Motion stream close failed: ${String(error)}`);
    }
    this.refuse("closed", "The controller disconnected");
  }

  /** An autonomous disarm latches the operator switch off and clears every
   *  program, so nothing resumes on the next enable. */
  async disarmed(c: Controller): Promise<void> {
    if (this.controller !== c) return;
    this.motion?.halt();
    await this.operator(false);
  }

  get connected(): boolean {
    return !!this.controller?.connected;
  }

  get bound(): Controller | null {
    return this.controller;
  }

  // --- actuation ---------------------------------------------------------------

  /** The operator's enable switch; off latches until switched on again and
   *  clears every program. */
  async operator(on: boolean): Promise<void> {
    if (!on) this.motion?.halt();
    const switched = this.arbiter.operator(on);
    if (!on) this.refuse("halted", "Mirror output was switched off");
    await switched;
  }

  /** Latches the drivers off for the rest of the process, disables them and
   *  closes the motion stream. True only when the disable was acknowledged. */
  async quiesce(): Promise<boolean> {
    const disarmed = await this.arbiter.quiesce();
    this.closeMotion();
    return disarmed;
  }

  get actuationPermitted(): boolean {
    return this.arbiter.permitted;
  }

  /** A profile an energized lease asked for while the drivers were already on another. */
  get missedProfile(): Profile | null {
    return this.arbiter.missed;
  }

  /** The drivers go on once the controller takes an ENABLE again. */
  get enabling(): boolean {
    return this.arbiter.enabling;
  }

  onEnabling(cb: () => void): void {
    this.arbiter.onEnabling = cb;
  }

  /** The drivers are on by an acknowledged ENABLE. */
  get driving(): boolean {
    return this.arbiter.driving;
  }

  // --- leases ------------------------------------------------------------------

  /** Exclusive per eye: throws while another session owns a requested eye. */
  acquire(owner: string, opts: AcquireOptions = {}): MotionLease {
    const eyes = opts.eyes === undefined || opts.eyes === "both" ? [...LANES] : [opts.eyes];
    for (const eye of eyes) {
      const holder = this.eyeOwner[eye];
      if (holder) throw new Error(`The ${eye} mirror is held by ${holder.owner}`);
    }
    const lease = new MotionLeaseImpl(this, owner, eyes, this.arbiter.acquire(owner, { profile: opts.profile }));
    for (const eye of eyes) {
      this.eyeOwner[eye] = lease;
      this.standing.set(eye, null);
    }
    this.wake(eyes); // opening is a command
    this.leases.add(lease);
    if (opts.from !== undefined) {
      this.inputs.push({ from: opts.from, port: owner, type: opts.type ?? { kind: "analysis", schema: "motion" } });
      this.draw();
    }
    return lease;
  }

  /** @internal */
  moving(eyes: readonly Lane[]): Lane[] {
    return eyes.filter(eye => !this.standing.has(eye));
  }

  /** @internal */
  stoppedBy(eyes: readonly Lane[]): string | null {
    return eyes.map(eye => this.standing.get(eye)).find(Boolean) ?? null;
  }

  /** @internal */
  wake(eyes: readonly Lane[]): Lane[] {
    return this.actuationPermitted ? eyes.filter(eye => this.standing.delete(eye)) : [];
  }

  /** Releases every lease `owner` still holds: the safety net behind a
   *  session teardown that stopped before its own release. */
  async releaseOwner(owner: string): Promise<void> {
    const held = [...this.leases].filter(lease => lease.owner === owner);
    const results = await Promise.allSettled(held.map(lease => lease.release()));
    for (const result of results)
      if (result.status === "rejected") report("motion", `${owner} lease release failed: ${String(result.reason)}`);
  }

  /** Who holds each eye. */
  owners(): Record<Lane, string | null> {
    return { L: this.eyeOwner.L?.owner ?? null, R: this.eyeOwner.R?.owner ?? null };
  }

  // --- shared reads --------------------------------------------------------------

  poseAt(hostNs: bigint | number): Pose | null {
    return this.motion?.poseAt(hostNs) ?? null;
  }

  /** Since the motion stream opened: records whose reader fell behind. */
  get exposureRecordsDropped(): number {
    return this.motion?.probe().exposureRecordsDropped ?? 0;
  }

  /** Every exposure record of every session goes to the IN port `sink`, across
   *  controller connections. */
  linkRecords(sink: InPort<ExposureRecord>): () => void {
    this.recordSinks.set(sink, this.motion?.linkRecords(sink) ?? null);
    return () => {
      this.recordSinks.get(sink)?.();
      this.recordSinks.delete(sink);
    };
  }

  /** Every calibration the node applied in this process, then each new one. */
  onCalibration(cb: (calibration: Calibration) => void): () => void {
    this.applied.forEach(calibration => cb(calibration));
    this.calibrationListeners.add(cb);
    return () => this.calibrationListeners.delete(cb);
  }

  /** Every exposure record of every session. */
  onExposure(cb: (record: ExposureRecord) => void): () => void {
    this.exposureListeners.add(cb);
    return () => this.exposureListeners.delete(cb);
  }

  onFault(cb: (fault: LeaseFault) => void): () => void {
    this.faultListeners.add(cb);
    return () => this.faultListeners.delete(cb);
  }

  /** The motion thread's probe; maxima reset per read, so readers share one
   *  snapshot for a short window. */
  probe(now = Date.now()): MotionProbe | null {
    if (!this.motion) return null;
    if (this.probeCache && now - this.probeCache.at < PROBE_CACHE_MS) return this.probeCache.probe;
    const probe = this.motion.probe();
    this.probeCache = { at: now, probe };
    for (const [reader, maxima] of this.unread) this.unread.set(reader, foldMaxima(maxima, probe));
    return probe;
  }

  /** The probe with its per-read maxima taken since this reader's previous
   *  call, whoever else read the probe in between. */
  probeFor(reader: string, now = Date.now()): MotionProbe | null {
    if (!this.unread.has(reader)) this.unread.set(reader, null);
    const probe = this.probe(now);
    const maxima = this.unread.get(reader) ?? null;
    this.unread.set(reader, null);
    if (!probe) return null;
    return maxima ? { ...probe, planning: { ...probe.planning, ...maxima.planning },
      controller: { ...probe.controller, ...maxima.controller } } : withoutMaxima(probe);
  }

  get calibrationId(): string {
    return this.calibration.id ?? "";
  }

  // --- lease internals -------------------------------------------------------------

  /** @internal */
  requireMotion(): Motion {
    if (!this.motion) throw new Error("No controller connected");
    return this.motion;
  }

  /** @internal */
  get liveMotion(): Motion | null {
    return this.motion;
  }

  /** @internal */
  applyReadout(readoutUs: Partial<Record<CameraName, number>>): void {
    this.readout = { ...this.readout, ...readoutUs };
    this.motion?.setReadout(this.readout);
  }

  /** @internal */
  applyCalibration(lease: MotionLeaseImpl, calibration: Calibration): void {
    if (this.eyeOwner.L !== lease || this.eyeOwner.R !== lease)
      throw new Error("Calibration needs both eyes");
    this.remember(calibration);
    this.motion?.setCalibration(calibration);
    this.calibration = calibration;
    this.judge();
  }

  private judge(): void {
    for (const lease of this.leases) lease.judge();
  }

  private remember(calibration: Calibration): void {
    const id = calibration.id ?? "";
    this.applied.delete(id);
    this.applied.set(id, calibration);
    while (this.applied.size > APPLIED_CALIBRATIONS) this.applied.delete(this.applied.keys().next().value!);
    this.calibrationListeners.forEach(cb => cb(calibration));
  }

  /** @internal Brakes `eyes` of the lease, both lanes at once when no other
   *  owner drives. */
  rest(lease: MotionLeaseImpl, eyes: readonly Lane[] = lease.eyes): void {
    const motion = this.motion;
    if (!motion) return;
    const shared = LANES.some(eye => this.eyeOwner[eye] && this.eyeOwner[eye] !== lease);
    if (!shared && eyes.length === LANES.length) return motion.halt();
    for (const eye of eyes) motion.halt(eye);
  }

  /** @internal Holds the released eyes still while another owner drives. */
  park(lease: MotionLeaseImpl): void {
    const motion = this.motion;
    if (!motion) return;
    const shared = LANES.some(eye => this.eyeOwner[eye] && this.eyeOwner[eye] !== lease);
    if (!shared) return motion.halt();
    for (const eye of lease.eyes) motion.hold(eye);
  }

  /** @internal */
  claimTrack(lease: MotionLeaseImpl, id: number): void {
    const holder = this.trackOwner.get(id);
    if (holder && holder !== lease) throw new Error(`Track ${id} is held by ${holder.owner}`);
    this.trackOwner.set(id, lease);
  }

  /** @internal */
  releaseTrack(lease: MotionLeaseImpl, id: number): void {
    if (this.trackOwner.get(id) !== lease) return;
    this.trackOwner.delete(id);
    this.motion?.dropTrack(id);
  }

  /** @internal */
  retire(lease: MotionLeaseImpl): void {
    this.leases.delete(lease);
    for (const eye of LANES) if (this.eyeOwner[eye] === lease) this.eyeOwner[eye] = null;
    this.inputs = this.inputs.filter(({ port }) => port !== lease.owner);
    this.draw();
    if (this.leases.size === 0 && Object.keys(this.readout).length) {
      this.readout = {};
      this.motion?.setReadout({ C: 0, L: 0, R: 0 });
    }
    if (this.leases.size === 0 && this.calibration !== IDENTITY_CALIBRATION) {
      this.calibration = IDENTITY_CALIBRATION;
      this.motion?.setCalibration(IDENTITY_CALIBRATION);
    }
  }

  /** An eye that stands already keeps its cause, unless the drivers go off. */
  private stand(stoppedBy: string | null): void {
    for (const eye of LANES) if (!stoppedBy || !this.standing.has(eye)) this.standing.set(eye, stoppedBy);
  }

  private refuse(kind: ActuationRefusal["kind"], detail: string): void {
    this.stand(null);
    this.judge();
    const refusal: ActuationRefusal = { source: "actuation", kind, detail };
    this.faultListeners.forEach(cb => cb(refusal));
  }

  /** Closes the stream and retires the node (tests, teardown). */
  dispose(): void {
    this.closeMotion();
    this.unregisterProbe();
    applyGraph(nodeId.controller(), {});
  }
}

class MotionLeaseImpl implements MotionLease {
  private readonly shortfallListeners = new Set<(volts: Shortfall) => void>();
  private told: Shortfall = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
  private released = false;
  private energizing: Promise<void> | null = null;
  private energized = false;
  private readonly tracks = new Set<number>();
  private readonly requests = new Set<number>();
  private readonly sources = new Map<number, { source: NativeTrackSource; unlink: (() => void) | null }>();
  private readonly nodeLinks = new Set<NodeLink>();
  private readonly exposureListeners = new Set<(record: ExposureRecord) => void>();
  private readonly faultListeners = new Set<(fault: LeaseFault) => void>();
  private readonly unsubscribe: Array<() => void>;

  constructor(
    private readonly node: MotionNode,
    readonly owner: string,
    readonly eyes: readonly Lane[],
    private readonly actuation: ActuationLease,
  ) {
    this.unsubscribe = [
      node.onExposure(record => {
        if (this.touches(record)) this.exposureListeners.forEach(cb => cb(record));
      }),
      node.onFault(fault => {
        if (fault.source === "actuation" || fault.lane === null || this.eyes.includes(fault.lane))
          this.faultListeners.forEach(cb => cb(fault));
      }),
    ];
  }

  private touches(record: ExposureRecord): boolean {
    if (record.requestId !== null && this.requests.has(record.requestId)) return true;
    return record.cameras.some(camera => {
      const eye = CAMERA_EYE[camera];
      return eye !== undefined && this.eyes.includes(eye);
    });
  }

  private alive(): void {
    if (this.released) throw new Error(`The ${this.owner} motion lease was released`);
  }

  private live(): Motion {
    this.alive();
    return this.node.requireMotion();
  }

  private own(eyes: readonly Lane[]): void {
    for (const eye of eyes)
      if (!this.eyes.includes(eye)) throw new Error(`${this.owner} does not hold the ${eye} mirror`);
  }

  get halted(): boolean {
    return !this.node.moving(this.eyes).length;
  }

  get stoppedBy(): string | null {
    return this.halted ? this.node.stoppedBy(this.eyes) : null;
  }

  moving(eye: Eye): readonly Lane[] {
    return this.node.moving(eyesOf(eye));
  }

  wake(eye: Eye): readonly Lane[] {
    if (this.released) return [];
    this.own(eyesOf(eye));
    return this.node.wake(eyesOf(eye));
  }

  private engage(): void {
    if (this.energizing || (this.energized && this.node.driving)) return;
    const pending = this.energize();
    this.energizing = pending;
    const settled = (ok: boolean) => {
      if (this.energizing !== pending) return;
      this.energizing = null;
      this.energized = ok;
    };
    pending.then(() => settled(true), error => {
      settled(false);
      if (this.released) return;
      const refusal: ActuationRefusal = { source: "actuation", kind: "refused", detail: String((error as Error)?.message ?? error) };
      this.faultListeners.forEach(cb => cb(refusal));
    });
  }

  async energize(): Promise<void> {
    this.alive();
    return this.actuation.energize();
  }

  setCalibration(calibration: Calibration): void {
    this.alive();
    this.node.applyCalibration(this, calibration);
  }

  setReadout(readoutUs: Partial<Record<CameraName, number>>): void {
    this.alive();
    this.node.applyReadout(readoutUs);
  }

  follow(eye: Eye, target: Target): readonly Lane[] {
    const motion = this.live(), eyes = eyesOf(eye);
    this.own(eyes);
    const moving = this.moving(eye), only = moving.length < eyes.length ? moving[0] : undefined;
    const sent = !moving.length ? null : only ? partOf(target, only) : target;
    if (!sent) return [];
    try {
      motion.follow(only ?? eye, sent);
    } catch (error) {
      // The planner stopped by itself and its fault is on the way: no target was refused, and the halt says the rest.
      if ((error as { code?: unknown }).code === "Superseded") return [];
      throw error;
    }
    this.judge();
    this.engage();
    return moving;
  }

  get shortfall(): Shortfall {
    const motion = this.released ? null : this.node.liveMotion, now = motion?.shortfall();
    const of = (eye: Lane) => now && this.moving(eye).length ? now[eye] : { x: 0, y: 0 };
    return { L: of("L"), R: of("R") };
  }

  onShortfall(cb: (volts: Shortfall) => void): () => void {
    this.shortfallListeners.add(cb);
    return () => this.shortfallListeners.delete(cb);
  }

  judge(): void {
    if (!this.shortfallListeners.size) return;
    const now = this.shortfall, was = this.told;
    if (LANES.every(eye => now[eye].x === was[eye].x && now[eye].y === was[eye].y)) return;
    this.told = now;
    this.shortfallListeners.forEach(cb => cb(now));
  }

  /** A program is no command: it would lie in the stream of a standing eye until the drivers go on. */
  private flies(eyes: readonly Lane[]): void {
    this.own(eyes);
    if (this.node.moving(eyes).length < eyes.length)
      throw Object.assign(new Error("The drivers went off, and no command named the eye since"), { code: "Superseded" });
  }

  async scan(eye: Eye, program: ScanProgram, options?: ScanPhase): Promise<ScanResult> {
    const motion = this.live();
    this.flies(eyesOf(eye));
    const drawn = await motion.scan(eye, program, options);
    this.judge();
    this.engage();
    return drawn;
  }

  prepareScan(eye: Eye, program: ScanProgram): Promise<boolean> {
    return this.live().prepareScan(eye, program);
  }

  async visits(list: Visit[], options?: VisitsOptions): Promise<void> {
    const motion = this.live();
    for (const visit of list) this.flies(eyesOf(visit.eye ?? "both"));
    await motion.visits(list, options);
    this.judge();
    this.engage();
  }

  prepareVisits(list: Visit[], options?: VisitsOptions): Promise<boolean> {
    return this.live().prepareVisits(list, options);
  }

  limits(): Record<Lane, LaneLimits> | null {
    const lanes = this.released ? null : this.node.probe()?.lanes;
    return lanes ? { L: lanes[0]!.limits, R: lanes[1]!.limits } : null;
  }

  commandPeaks(): Record<Lane, { volts: number; revision: number }> | null {
    const lanes = this.released ? null : this.node.probe()?.lanes;
    const peak = (i: 0 | 1) => {
      const { commandPeakVolts: v, revision } = lanes![i]!.program;
      return { volts: Math.max(Math.abs(v.x), Math.abs(v.y)), revision };
    };
    return lanes ? { L: peak(0), R: peak(1) } : null;
  }

  expose(request: TimedExposure): number {
    const motion = this.live();
    this.own(request.cameras.flatMap(camera => CAMERA_EYE[camera] ?? []));
    this.engage();
    const id = motion.expose(request);
    this.requests.add(id);
    if ("replaces" in request) for (const old of request.replaces ?? []) this.requests.delete(old);
    return id;
  }

  setTrack(id: number, track: Track): number {
    const motion = this.live();
    this.node.claimTrack(this, id);
    this.tracks.add(id);
    return motion.setTrack(id, track);
  }

  dropTrack(id: number): void {
    if (!this.tracks.delete(id)) return;
    this.unlinkSource(id);
    this.sources.delete(id);
    this.node.releaseTrack(this, id);
  }

  cancelExposure(requestId: number): void {
    if (!this.requests.has(requestId)) return;
    this.node.liveMotion?.cancelExposure(requestId);
  }

  attachTrackSource(id: number, source: NativeTrackSource): () => void {
    this.alive();
    this.node.claimTrack(this, id);
    this.tracks.add(id);
    this.unlinkSource(id);
    const motion = this.node.liveMotion;
    this.sources.set(id, { source, unlink: motion ? motion.linkTrack(id, source) : null });
    return () => {
      if (this.sources.get(id)?.source !== source) return;
      this.unlinkSource(id);
      this.sources.delete(id);
    };
  }

  private unlinkSource(id: number): void {
    const entry = this.sources.get(id);
    if (!entry?.unlink) return;
    const unlink = entry.unlink;
    entry.unlink = null;
    try {
      unlink();
    } catch (error) {
      report("motion", `Track ${id} source detach failed: ${String(error)}`);
    }
  }

  linkExposures(camera: CameraName, sink: string): () => void {
    return this.linkNode({ kind: "exposures", camera, sink, unlink: null });
  }

  linkPose(eye: Lane, sink: string): () => void {
    return this.linkNode({ kind: "pose", eye, sink, unlink: null });
  }

  drive(eye: Lane, source: string): () => void {
    this.own([eye]);
    if (!this.moving(eye).length) return () => {};
    const end = this.linkNode({ kind: "setpoint", eye, sink: source, unlink: null });
    if (this.node.liveMotion) this.engage();
    return end;
  }

  private linkNode(link: NodeLink): () => void {
    this.alive();
    const motion = this.node.liveMotion;
    if (motion) link.unlink = connectNode(motion, link);
    this.nodeLinks.add(link);
    return () => {
      if (!this.nodeLinks.delete(link)) return;
      this.unlinkNode(link);
    };
  }

  private unlinkNode(link: NodeLink): void {
    const unlink = link.unlink;
    link.unlink = null;
    try {
      unlink?.();
    } catch (error) {
      report("motion", `${link.kind} link to ${link.sink} failed to close: ${String(error)}`);
    }
  }

  /** @internal */
  linkSources(motion: Motion): void {
    for (const [id, entry] of this.sources) {
      if (entry.unlink) continue;
      entry.unlink = motion.linkTrack(id, entry.source);
    }
    for (const link of this.nodeLinks) {
      if (link.unlink || link.kind === "setpoint" && !this.moving(link.eye).length) continue;
      try {
        link.unlink = connectNode(motion, link);
      } catch (error) {
        report("motion", `${link.kind} link to ${link.sink} failed: ${String(error)}`);
      }
    }
  }

  /** @internal */
  unlinkSources(): void {
    for (const id of this.sources.keys()) this.unlinkSource(id);
    for (const link of this.nodeLinks) this.unlinkNode(link);
  }

  halt(eye?: Eye): void {
    if (this.released) return;
    const eyes = eye === undefined ? this.eyes : eyesOf(eye);
    this.own(eyes);
    this.node.rest(this, eyes);
    this.judge();
  }

  hold(eye: Eye): void {
    const motion = this.live();
    this.own(eyesOf(eye));
    motion.hold(eye);
    this.judge();
  }

  poseAt(hostNs: bigint | number): Pose | null {
    return this.node.poseAt(hostNs);
  }

  onExposure(cb: (record: ExposureRecord) => void): () => void {
    this.exposureListeners.add(cb);
    return () => this.exposureListeners.delete(cb);
  }

  onFault(cb: (fault: LeaseFault) => void): () => void {
    this.faultListeners.add(cb);
    return () => this.faultListeners.delete(cb);
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    try {
      for (const id of [...this.tracks]) this.attempt(`drop track ${id}`, () => this.dropTrack(id));
      for (const id of this.requests) this.attempt(`cancel exposure ${id}`, () => this.node.liveMotion?.cancelExposure(id));
      this.requests.clear();
      for (const link of this.nodeLinks) this.unlinkNode(link);
      this.nodeLinks.clear();
      this.attempt("park", () => this.node.park(this));
      this.attempt("shortfall", () => this.judge());
      this.shortfallListeners.clear();
      this.unsubscribe.forEach(unsubscribe => unsubscribe());
      this.exposureListeners.clear();
      this.faultListeners.clear();
      this.attempt("retire", () => this.node.retire(this));
    } finally {
      await this.actuation.release();
    }
  }

  private attempt(step: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      report("motion", `${this.owner} release: ${step} failed: ${String(error)}`);
    }
  }
}

function connectNode(motion: Motion, link: NodeLink): () => void {
  switch (link.kind) {
    case "pose": return motion.linkPose(link.eye, link.sink);
    case "exposures": return motion.linkExposures(link.camera, link.sink);
    case "setpoint": return motion.linkSetpoint(link.eye, link.sink);
  }
}

// --- module singleton -------------------------------------------------------------

let singleton: MotionNode | null = null;

export function motionNode(): MotionNode {
  if (!singleton) singleton = new MotionNode();
  return singleton;
}

/** Releases `owner`'s leases without creating the node. */
export function releaseMotionLeases(owner: string): Promise<void> {
  return singleton?.releaseOwner(owner) ?? Promise.resolve();
}

/** Test hook: install a node built with fakes, or clear it. */
export function setMotionNodeForTest(node: MotionNode | null): void {
  singleton?.dispose();
  singleton = node;
}
