// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A multi-target tour on the motion node. The session keeps the roster, the
// wide-camera tracks, exposure choices and vergence; the motion planner owns
// every trajectory. Each wide track feeds its planner track natively (tracker
// -> IMM -> planner); the tour goes through visits.
// spec: docs/spec/application/multi-fovea.md#tour

import type { Point2d } from "core/Geometry";
import type { ExposureRecord, MotionProbe, Visit, VisitsOptions } from "core/Motion";
import type { MultiTrackResult } from "core/Tracker";
import { Protocol } from "core/Controller";
import { guarded, report, type ReportLevel } from "@orchestrator/diagnostics";
import { endsPrograms, plannerStop, type LeaseFault, type MotionLease, type NativeTrackSource } from "@orchestrator/motion-node";
import type { CameraLease } from "@orchestrator/registry";
import { hostNowNs } from "@orchestrator/time-align";
import {
  idleRolling, STEERING_TIMEOUT_MS, type FixedStripAxisInput, type FoveaGains, type GainObservation, type MirrorPaths,
  type MotionHealth, type MultiFoveaResult, type RollingTelemetry, type SteeringInput, type StereoObservation,
  type TargetExposure,
} from "../contract";
import type { RecordedRoster } from "../../../../docs/schema/fovea";
import { scanResidual, type ScanResidual } from "@modules/mirror-link/residual";
import { ROLLING_LIMITS } from "./defaults";
import { checkGains, foveaGains, RollingGains } from "./gains";
import { FaultLog } from "./fault-log";
import { assignMonoEyes } from "./mono";
import { predictedAngle, predictedStripAxis, TargetPredictor, type Estimate } from "./prediction";
import { armVisitCameras, holdTriggeredCameras } from "@orchestrator/camera-settings";
import { TargetRoster, type Target, type TargetDefinition } from "./targets";
import { OUTPUT_OFF, stoppedTitle, WAITING, WAITING_LINK } from "@lib/motion-status";
import { refusedKeys, STARVED, TOUR_HALTED, TOUR_LINK_LOST, TOUR_STALLED, TOUR_STOPPED, TOUR_WAITING, type TargetRefusal } from "./refusal";
import { checkTrack, RollingTracks, type TrackFeedParams, type WideSource } from "./tracking";
import { RollingVergence, type ExposureContext, type StereoProjection } from "./vergence";
import { wideVergenceCrop } from "./vergence-crop";
import { buildScope, type MirrorScope } from "../mirror-scope";
import { shapeOutline, targetVisit, tourOrder, type VisitAim, type VisitContext } from "./visits";
import type { Eye } from "@lib/eyes";
import { nsToUs } from "@lib/util/time";

const EYES = ["L", "R"] as const;
const RECENT_EXPOSURES = 24;
const TRACK_TELEMETRY_MS = 33;
const HEALTH_MS = 1_000;
/** How soon an ended tour shows that the output is on again. */
const STAND_MS = 200;
/** Deadline skips in a row that mark a target starved: its landing phase
 *  keeps missing the code boundary. */
const STARVED_ROUNDS = 5;
/** A measured strip axis re-plans the tour once it moves this far. */
const AXIS_STEP_DEG = 2;
const AXIS_REPLAN_MS = 250;
const FIXED_AXIS_FRESH_MS = 500;
/** Visits remembered past the ones a list still flies, for records that arrive late. */
const MAX_BINDINGS = 256;
type Undo = () => Promise<void> | void;

export interface LiveRig {
  leases: Record<Eye, CameraLease>;
  /** The motion lease, calibrated for this rig; `aim` re-sends the tour after
   *  a recalibration. */
  acquireMotion(aim: () => void): Promise<{ lease: MotionLease; release(): Promise<void> }>;
  V2A: Record<Eye, (volts: Point2d) => Point2d>;
  baselineMm: number;
  gains?: FoveaGains;
  wide?: WideSource;
  wideClockReady?(): boolean;
  stereoProjection?: StereoProjection;
  autoReorder?(): boolean;
  /** The tour's jump and quality, as sent with its visits. */
  tourJumps?(): Jumps;
  /** Why the mirrors cannot move; null = they can. */
  haltBlock?(): string | null;
  probe?(): MotionProbe | null;
  busy(): string | null;
  acquirePreviews(): Promise<void>;
  releasePreviews(): void;
  publish(status: RollingTelemetry): void;
  /** The roster changed: targets added, removed, renamed, paused or moved
   *  between eyes. */
  roster?(snapshot: RecordedRoster): void;
  /** The target of a visit, before the visit is sent. */
  visitNamed?(visitId: number, target: string): void;
}

function rosterRevisions(roster: TargetRoster, previous: RollingTelemetry["eyeEnabledSince"] = {}) {
  const targets = roster.list();
  return {
    revisions: Object.fromEntries(targets.map(t => [t.id, t.revision])),
    eyeEnabledSince: Object.fromEntries(targets.filter(t => t.enabled).map(({ id, eyes, revision }) => [
      id, { ...(eyes !== "R" && { L: previous[id]?.L ?? revision }),
        ...(eyes !== "L" && { R: previous[id]?.R ?? revision }) },
    ])),
  };
}

export function liveRoster(targets: TargetDefinition[], wide?: WideSource, gains?: FoveaGains) {
  const limits = ROLLING_LIMITS;
  if (!Array.isArray(targets) || targets.length > limits.maxTargets)
    throw new Error(`Expected a list of at most ${limits.maxTargets} targets`);
  for (const target of targets) {
    const { location, program, distanceMm, eyes, autoVergence } = target;
    if (autoVergence && program.kind !== "object" && eyes !== "stereo") throw new Error("Scan auto vergence requires stereo");
    if (distanceMm !== null && !(distanceMm >= 1 && distanceMm <= 1_000_000))
      throw new Error("Manual vergence distance outside live limits");
    if (gains) checkGains(target, gains);
    if (location.kind === "track") checkTrack(location, wide);
    else if (location.kind !== "fixed" ||
        Math.max(Math.abs(location.angle.x), Math.abs(location.angle.y)) >= Math.PI / 2)
      throw new Error("Fixed pose outside forward field of view");
    if (eyes !== "L" && eyes !== "R" && eyes !== "stereo") throw new Error("Invalid eye assignment");
    if (program.kind === "object") {
      if (program.exposureUs < limits.minExposureUs || program.exposureUs > limits.maxExposureUs)
        throw new Error("Object exposure outside live limits");
    } else {
      if (program.kind !== "ring" && program.kind !== "strip") throw new Error("Invalid scan program");
      const { scan_hz } = program.profile;
      if (scan_hz < limits.minHz || scan_hz > limits.maxHz) throw new Error("Scan frequency outside live limits");
    }
  }
  const roster = new TargetRoster();
  roster.sync(targets);
  return roster;
}

function failure(e: unknown, level?: ReportLevel): MultiFoveaResult {
  const reason = e instanceof Error ? e.message : String(e);
  if (level) report("multi-fovea", reason, level);
  return { ok: false, reason };
}

function refusalName(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : error instanceof Error ? error.message : String(error);
}

/** Radians one d of drive turns the mirror by. */
function radPerD(V2A: (volts: Point2d) => Point2d): number {
  const rest = V2A({ x: 0, y: 0 }), volt = V2A({ x: 1, y: 0 });
  return Math.hypot(volt.x - rest.x, volt.y - rest.y) / Protocol.Limits.D_PER_VOLT;
}

/** What the mirrors left of a visit: the smaller size and the larger ringing of
 *  its eyes. The modelled mirror and `strayRad`, the farthest a mirror of the
 *  calibration's spread strays, both count. */
function visitResidual(record: ExposureRecord, strayRad: number, eyes: Eye[], { V2A, wide }: Pick<LiveRig, "V2A" | "wide">): ScanResidual | null {
  const residuals = eyes.flatMap(eye => {
    const e = eyeRecord(record, eye);
    if (!e) return [];
    const perD = radPerD(V2A[eye]);
    return scanResidual({
      reach: e.reach,
      departures: e.residualRad === null ? [] : [e.residualRad, strayRad].map(rad => ({ rad, d: rad / perD })),
      focalPx: wide?.field?.foveaFocalPx?.[eye] ?? null,
    });
  });
  if (!residuals.length) return null;
  const worst = residuals.reduce((a, b) => (b.errorRad ?? 0) > (a.errorRad ?? 0) ? b : a);
  const reach = Math.min(...residuals.map(r => r.reach));
  const settled = residuals.every(r => r.settled);
  return { ...worst, reach, settled, clean: settled && reach >= 1 };
}

/** A tracked visit flown on a sample older than the target's max age: the
 *  tracker lost it and the lanes hold its last aim. */
function trackAgeExceeded(target: Target, record: ExposureRecord, eyes: Eye[]) {
  if (target.location.kind !== "track") return false;
  const { maxAgeUs } = target.location;
  return eyes.some(eye => {
    const track = eyeRecord(record, eye)?.track;
    return track !== undefined && track !== null && track.ageUs > maxAgeUs;
  });
}

/** The record without its command segments and mirror samples. */
function summary(record: ExposureRecord): ExposureRecord {
  const eye = (e: ExposureRecord["left"]) => e && { ...e, segments: [], mirror: [] };
  return { ...record, left: eye(record.left), right: eye(record.right) };
}

function eyeRecord(record: ExposureRecord, eye: Eye) {
  return eye === "L" ? record.left : record.right;
}

/** Modelled mirror volts at a controller time, from the record's samples. */
function mirrorVolts(record: ExposureRecord, eye: Eye, tUs: number): Point2d | undefined {
  const samples = eyeRecord(record, eye)?.mirror;
  if (!samples?.length) return;
  const i = samples.findIndex(s => Number(s.tUs) >= tUs);
  const scale = Protocol.Limits.D_PER_VOLT;
  if (i < 0) return { x: samples.at(-1)!.x / scale, y: samples.at(-1)!.y / scale };
  if (i === 0) return { x: samples[0].x / scale, y: samples[0].y / scale };
  const a = samples[i - 1], b = samples[i];
  const r = (tUs - Number(a.tUs)) / (Number(b.tUs) - Number(a.tUs));
  return { x: (a.x + r * (b.x - a.x)) / scale, y: (a.y + r * (b.y - a.y)) / scale };
}

type Binding = { id: string; revision: number; generation: number; steered: boolean };
type Sent = {
  visits: Visit[]; changed: Set<string>; targets: ReadonlyMap<string, Target>;
  /** The lowest visit ID this list introduced. */
  firstId: number;
};
/** A target's visit in a list being sent; `previous` is its last applied one. */
type Jumps = Pick<VisitsOptions, "jumpUs" | "quality">;

function sameJumps(a: Jumps, b: Jumps | undefined) {
  return !!b && a.jumpUs === b.jumpUs && a.quality === b.quality;
}

type Entry = { target: Target; visit: Visit; previous?: true };
/** A refused target revision: the tour flies its last applied visit, or
 *  leaves it out, until the target or the calibration changes. */
type Held = { revision: number; refusal: TargetRefusal };

type Plan = {
  lease: MotionLease;
  roster: TargetRoster;
  originNs: bigint;
  predictor: TargetPredictor;
  tracks?: RollingTracks;
  vergence: RollingVergence;
  gains: RollingGains;
};

export class RollingSession {
  private state = idleRolling();
  private plan?: Plan;
  private abort?: AbortController;
  private done?: Promise<void>;
  private closing = false;
  private rejectedEdit?: string;
  private lastTrackPublish = 0;
  private steering?: SteeringInput & { trackId: number };
  private releaseTimer?: ReturnType<typeof setTimeout>;
  private readonly fixedStripAxes = new WeakMap<Target, { angleDeg: number; receivedMs: number }>();
  /** Visit IDs of recent lists, by the target each one visits. */
  private readonly bindings = new Map<number, Binding>();
  private nextVisitId = 1;
  private nextTrackId = 1;
  private readonly trackIds = new Map<string, { generation: number; trackId: number }>();
  /** The newest list seen flying, and the ones sent after it, oldest first. */
  private accepted?: Sent;
  private pending: Sent[] = [];
  private planned = new Map<string, { stripAxisDeg?: number; distanceMm: number | null; inTour: boolean }>();
  private lastReplanMs = 0;
  private replanTimer?: ReturnType<typeof setTimeout>;
  private sentJumps?: Jumps;
  private sending?: Promise<void>;
  private tourDue = false;
  /** The newest full record per target and eye, for mirror paths. */
  private readonly latest = new Map<string, ExposureRecord>();
  /** Rounds in a row each target missed its code-boundary deadline. */
  private readonly skipStreaks = new Map<string, number>();
  private readonly refusals = new Map<string, Held>();
  /** Tracked targets in the tour, by the generation that joined: a lost
   *  track's visits fly on at its held aim until a sample comes back. */
  private readonly joined = new Map<string, number>();
  /** Longest planning pass seen this tour; the probe's maxima are per probe. */
  private planningPeakUs = 0;
  /** Stream counters at the tour's first probe: the health shows this tour's. */
  private counterBase?: Pick<MotionProbe, "underruns" | "lateRetries" | "replans" | "restarts">;
  /** Faults reported this tour, by name. */
  private faultEvents: Record<string, number> = {};
  private readonly faultLog = new FaultLog(line => report("multi-fovea", `Motion fault: ${line}`, "warning"));
  private lastCounters?: Pick<MotionProbe, "underruns" | "restarts">;
  /** The planner gave up on the tour; only Stop, then Start flies it again. */
  private stopped = false;

  constructor(private readonly deps: LiveRig) {
    this.publish({ available: true });
  }

  get phase() { return this.state.phase; }

  private publish(update: Partial<RollingTelemetry>) {
    this.state = { ...this.state, ...update };
    if (update.targets || update.phase) this.postRoster();
    this.deps.publish(this.state);
  }

  private lastRoster = "";

  /** The roster the recorder keeps, as the targets now stand. */
  rosterSnapshot(): RecordedRoster {
    const active = this.state.phase === "running" || this.state.phase === "starting";
    return { targets: active ? this.state.targets.map(({ id, label, enabled, eyes }) => ({
      id, label, enabled, eyes: eyes === "stereo" ? "both" as const : eyes })) : [] };
  }

  private postRoster() {
    const snapshot = this.rosterSnapshot();
    const key = JSON.stringify(snapshot);
    if (key === this.lastRoster) return;
    this.lastRoster = key;
    this.deps.roster?.(snapshot);
  }

  private assignEyes(targets: TargetDefinition[]) {
    if (!Array.isArray(targets) || targets.length > ROLLING_LIMITS.maxTargets)
      throw new Error(`Expected a list of at most ${ROLLING_LIMITS.maxTargets} targets`);
    const tracks = this.tracks();
    const aims = new Map(targets.map(target => [target.id, tracks.find(track => track.id === target.id)?.angle ?? undefined]));
    const assigned = assignMonoEyes(targets, this.deps.wide?.field, aims, this.deps.autoReorder?.() ?? true);
    const edits = [...assigned].filter(([id, eye]) => targets.find(target => target.id === id)?.eyes !== eye);
    const monoAssignments = edits.length ? Object.fromEntries(edits) : undefined;
    const normalized = targets.map(target => {
      const eyes = assigned.get(target.id);
      return eyes && eyes !== target.eyes ? { ...target, eyes } : target;
    });
    return { targets: normalized, result: monoAssignments ? { ok: true, monoAssignments } as const : { ok: true } as const };
  }

  /** Aborting `signal` before the tour runs ends the start like `stop`. */
  async start(targets: TargetDefinition[], signal?: AbortSignal): Promise<MultiFoveaResult> {
    if (this.closing || this.phase !== "idle") return failure("Rolling session unavailable", "warning");
    const busy = this.deps.busy();
    if (busy) return failure(busy, "warning");
    const block = this.deps.haltBlock?.();
    if (block) {
      // Without a controller from the start nothing went off: an edit may still start the first tour.
      if (block === OUTPUT_OFF && !this.standing) this.stand(null);
      return failure(block, "warning");
    }
    let roster: TargetRoster;
    let assignment: ReturnType<RollingSession["assignEyes"]>;
    try {
      assignment = this.assignEyes(targets);
      targets = assignment.targets;
      roster = liveRoster(targets, this.deps.wide, this.deps.gains);
    } catch (error) { return failure(error, "warning"); }
    this.rejectedEdit = undefined;
    clearInterval(this.standing);
    this.standing = undefined;
    this.abort = new AbortController();
    this.publish({ ...idleRolling(), available: true, phase: "starting", targets, ...rosterRevisions(roster) });
    const started = Promise.withResolvers<MultiFoveaResult>();
    this.done = this.execute(roster, this.abort.signal, result => started.resolve(result.ok ? assignment.result : result));
    const cancel = () => { if (this.phase === "starting") void this.stop(); };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    return started.promise.finally(() => signal?.removeEventListener("abort", cancel));
  }

  update(targets: TargetDefinition[]): MultiFoveaResult {
    const plan = this.plan;
    if (this.phase !== "running" || !plan) return failure("No active rolling session", "warning");
    try {
      const assignment = this.assignEyes(targets);
      targets = assignment.targets;
      liveRoster(targets, this.deps.wide, this.deps.gains);
      plan.roster.sync(targets);
      this.rejectedEdit = undefined;
      const aim = this.steering;
      if (aim && plan.roster.get(aim.id)?.revision !== aim.revision) this.clearSteering();
      this.syncTargets(plan);
      const id = this.state.targetId;
      const current = id && plan.roster.get(id);
      this.publish({ targets, ...rosterRevisions(plan.roster, this.state.eyeEnabledSince), tracks: this.tracks(),
        targetId: current ? current.id : null, vergence: plan.vergence.telemetry() });
      this.sendTour();
      return assignment.result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== this.rejectedEdit) report("multi-fovea", reason, "warning");
      this.rejectedEdit = reason;
      return { ok: false, reason };
    }
  }

  private syncTargets(plan: Plan) {
    plan.tracks?.sync(this.steering?.id);
    plan.vergence.sync(plan.roster);
    plan.tracks?.refresh();
    const minimum = plan.gains.minimum(plan.roster.list());
    if (plan.gains.needsUpdate(minimum))
      plan.gains.apply(minimum).catch(error => report("multi-fovea", `Could not apply fovea gain (${String(error)})`, "warning"));
  }

  steer({ id, revision, angle }: SteeringInput): MultiFoveaResult {
    const plan = this.plan;
    const target = plan?.roster.get(id);
    if (this.phase !== "running" || !plan || !target?.enabled || target.revision !== revision)
      return failure("Target changed during steering");
    if (angle === null) {
      if (this.steering?.id === id) this.releaseSteering();
      return { ok: true };
    }
    if (!Number.isFinite(angle.x) || !Number.isFinite(angle.y) ||
        Math.max(Math.abs(angle.x), Math.abs(angle.y)) >= Math.PI / 2)
      return failure("Invalid steering angle", "warning");
    const changed = this.steering?.id !== id;
    if (changed && this.steering) this.clearSteering();
    if (changed) this.refusals.delete(id);
    this.fixedStripAxes.delete(target);
    this.steering = { id, revision, angle, trackId: this.steering?.trackId ?? this.nextTrackId++ };
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => this.releaseSteering(), STEERING_TIMEOUT_MS);
    plan.lease.setTrack(this.steering.trackId, {
      direction: angle, velocity: { x: 0, y: 0 }, distanceMm: this.distanceOf(target, angle) ?? undefined,
      atNs: hostNowNs(), maxAgeUs: STEERING_TIMEOUT_MS * 1000,
    });
    if (changed) {
      plan.tracks?.sync(id);
      plan.vergence.setManualTarget(id);
      this.publish({ tracks: this.tracks(), vergence: plan.vergence.telemetry() });
      this.sendTour();
    }
    return { ok: true };
  }

  private clearSteering() {
    clearTimeout(this.releaseTimer);
    const steering = this.steering;
    this.steering = undefined;
    if (steering) this.plan?.lease.dropTrack(steering.trackId);
    this.plan?.vergence.setManualTarget();
  }

  private releaseSteering() {
    this.clearSteering();
    const plan = this.plan;
    if (!plan) return;
    plan.tracks?.sync();
    this.publish({ tracks: this.tracks(), vergence: plan.vergence.telemetry() });
    this.sendTour();
  }

  /** Re-sends a sent tour when its jump settings changed. */
  retune() {
    if (this.sentJumps && !sameJumps(this.deps.tourJumps?.() ?? {}, this.sentJumps)) this.sendTour();
  }

  reseed(id: string): MultiFoveaResult {
    const plan = this.plan;
    if (this.phase !== "running" || !plan?.tracks) return failure("No active rolling session", "warning");
    const target = plan.roster.get(id);
    if (!target?.enabled || target.location.kind !== "track") return failure("Select an active moving target", "warning");
    plan.roster.reseed(id, target.revision, target.location.roi);
    if (this.steering?.id === id) this.clearSteering();
    this.syncTargets(plan);
    this.publish({ ...rosterRevisions(plan.roster, this.state.eyeEnabledSince), tracks: this.tracks(),
      vergence: plan.vergence.telemetry() });
    this.sendTour();
    return { ok: true };
  }

  observeFixedStripAxis({ id, revision, angleDeg }: FixedStripAxisInput): MultiFoveaResult {
    const target = this.plan?.roster.get(id);
    if (this.phase !== "running" || !target?.enabled || target.revision !== revision ||
        target.location.kind !== "fixed" || target.program.kind !== "strip" || !target.program.autoAxis ||
        this.steering?.id === id) return failure("No matching fixed strip");
    if (angleDeg === null) this.fixedStripAxes.delete(target);
    else {
      if (!Number.isFinite(angleDeg) || Math.abs(angleDeg) > 180) return failure("Invalid strip axis");
      this.fixedStripAxes.set(target, { angleDeg, receivedMs: performance.now() });
    }
    this.replanIfMoved(target);
    return { ok: true };
  }

  observeGain({ id, revision, exposureId, eye, luma }: GainObservation): MultiFoveaResult {
    const plan = this.plan;
    if (this.phase !== "running" || !plan) return failure("No active rolling session");
    const target = plan.roster.get(id);
    const exposure = this.state.exposures.find(e => e.id === id && e.revision === revision &&
      e.record.id === exposureId && e.eyes.includes(eye));
    const gain = exposure?.gain?.[eye];
    if (!target?.enabled || target.revision !== revision || exposure?.steered || !gain ||
        !plan.gains.observe(target, eye, exposureId, gain, luma)) return failure("No matching automatic gain exposure");
    return { ok: true };
  }

  observeStereo(observation: StereoObservation): MultiFoveaResult {
    const plan = this.plan;
    if (this.phase !== "running" || !plan?.vergence.observe(observation)) return failure("No matching active exposure");
    this.publish({ vergence: plan.vergence.telemetry() });
    plan.tracks?.refresh(observation.id);
    const target = plan.roster.get(observation.id);
    if (target) this.replanIfMoved(target);
    return { ok: true };
  }

  /** Mirror paths of each enabled target's newest exposure, in wide pixels. */
  mirrorPaths(project: (eye: Eye, angles: Point2d[]) => Point2d[]): MirrorPaths {
    const paths: MirrorPaths = { L: [], R: [] };
    for (const [key, record] of this.latest) {
      const eye = key[0] as Eye, id = key.slice(1);
      const target = this.plan?.roster.get(id), e = eyeRecord(record, eye);
      if (!target?.enabled || (target.eyes !== "stereo" && target.eyes !== eye) || !e?.mirror.length) continue;
      const scale = Protocol.Limits.D_PER_VOLT;
      const angles = e.mirror.map(s => this.deps.V2A[eye]({ x: s.x / scale, y: s.y / scale }));
      const open = e.mirror.findIndex(s => s.tUs >= e.riseUs);
      const close = e.mirror.findLastIndex(s => s.tUs <= e.fallUs);
      const center = e.reach < 1 ? e.intended?.center : undefined;
      paths[eye].push({ id, points: project(eye, angles),
        exposure: [Math.max(0, open), close < 0 ? e.mirror.length - 1 : close],
        ...(center && { asked: project(eye, shapeOutline(target.program, this.stripAxisDeg(target))
          .map(p => ({ x: center.x + p.x, y: center.y + p.y }))) }) });
    }
    return paths;
  }

  /** The planned path of both lanes over the newest tour loop. */
  mirrorScope(): MirrorScope | null {
    const lease = this.plan?.lease;
    if (this.phase !== "running" || !lease) return null;
    return buildScope(this.state.exposures, ns => lease.poseAt(ns));
  }

  private tracks() {
    return this.plan?.tracks?.telemetry(hostNowNs()) ?? [];
  }

  onTrackBatch(batch: MultiTrackResult, clockIssue: string | null) {
    const plan = this.plan;
    if (!plan?.tracks || !this.state.targets.some(t => t.enabled && t.location.kind === "track")) return;
    plan.tracks.observe(batch, clockIssue);
    const now = performance.now();
    if (now - this.lastTrackPublish >= TRACK_TELEMETRY_MS) {
      this.lastTrackPublish = now;
      plan.tracks.refresh();
      this.publish({ tracks: this.tracks() });
    }
  }

  async stop(): Promise<MultiFoveaResult> {
    if (this.phase === "running" || this.phase === "starting") {
      this.publish({ phase: "stopping" });
      this.abort?.abort();
    }
    await this.done;
    return this.state.error ? failure(this.state.error) : { ok: true };
  }

  markUnavailable(reason: string): void {
    this.publish({ phase: "fault", available: false, error: this.state.error ?? reason });
  }

  async dispose() {
    this.closing = true;
    await this.stop();
    clearInterval(this.standing);
  }

  // ---- tour ---------------------------------------------------------------------

  private distanceOf(target: Target, aim: Point2d): number | null {
    const auto = this.plan?.vergence.distance(target, Math.abs(aim.x));
    return auto ?? target.distanceMm;
  }

  private trackIdOf(target: Target) {
    const known = this.trackIds.get(target.id);
    if (known?.generation === target.generation) return known.trackId;
    const trackId = this.nextTrackId++;
    this.trackIds.set(target.id, { generation: target.generation, trackId });
    return trackId;
  }

  private attachTrack(lease: MotionLease, target: Target, source: NativeTrackSource) {
    const trackId = this.trackIdOf(target);
    lease.attachTrackSource(trackId, source);
    return () => {
      lease.dropTrack(trackId);
      if (this.trackIds.get(target.id)?.trackId === trackId) this.trackIds.delete(target.id);
    };
  }

  private feedParams(target: Target): Omit<TrackFeedParams, "live"> {
    if (target.location.kind !== "track") throw new Error("Expected a tracked target");
    const { aimOffset, maxAgeUs, maxSpeedRadS } = target.location;
    const center = this.plan?.predictor.snapshot(target)?.center ?? { x: 0, y: 0 };
    const distanceMm = this.distanceOf(target, { x: center.x + aimOffset.x, y: center.y + aimOffset.y });
    return { offset: aimOffset, distanceMm, maxAgeUs, maxSpeedRadS };
  }

  private stripAxisDeg(target: Target): number | undefined {
    if (target.program.kind !== "strip" || !target.program.autoAxis) return;
    if (target.location.kind === "fixed") {
      const observed = this.fixedStripAxes.get(target);
      return observed && performance.now() - observed.receivedMs <= FIXED_AXIS_FRESH_MS ? observed.angleDeg : undefined;
    }
    const estimate = this.plan?.predictor.snapshot(target);
    const nowUs = nsToUs(hostNowNs());
    return predictedStripAxis(target, estimate, nowUs, nowUs) ??
      (estimate?.status === "lost" ? this.planned.get(target.id)?.stripAxisDeg : undefined);
  }

  private aimOf(target: Target): VisitAim | undefined {
    const steering = this.steering;
    if (steering?.id === target.id && steering.revision === target.revision)
      return { kind: "track", trackId: steering.trackId };
    if (target.location.kind === "fixed")
      return { kind: "angles", angle: target.location.angle, distanceMm: this.distanceOf(target, target.location.angle) };
    // A track joins the tour once it has a measured direction and stays.
    if (this.joined.get(target.id) !== target.generation) {
      const estimate = this.plan?.predictor.snapshot(target);
      if (estimate?.status !== "tracked" || !estimate.center) return;
      this.joined.set(target.id, target.generation);
    }
    return { kind: "track", trackId: this.trackIdOf(target) };
  }

  /** Sends the tour as it now stands, one at a time; the tour in flight goes
   *  on with it behind the visits it has planned. */
  private sendTour(): Promise<void> {
    this.tourDue = true;
    return this.sending ??= this.sendTours();
  }

  private async sendTours() {
    while (this.tourDue) {
      this.tourDue = false;
      try { await this.flyTour(); }
      catch (error) { report("multi-fovea", `Could not plan the tour (${String(error)})`, "error"); }
    }
    this.sending = undefined;
  }

  /** The steered and the tracked targets' tracks. */
  private liveTracks(): Set<number | undefined> {
    return new Set([this.steering?.trackId, ...Array.from(this.trackIds.values(), t => t.trackId)]);
  }

  /** Flies the tour when its visits changed, its shapes found off this
   *  thread. A refused target flies its last applied visit, or is left out,
   *  and the others fly on. */
  private async flyTour() {
    const plan = this.plan;
    if (!plan || this.stopped) return;
    clearTimeout(this.replanTimer);
    this.replanTimer = undefined;
    this.lastReplanMs = performance.now();
    const enabled = plan.roster.list().filter(t => t.enabled);
    for (const [id, held] of this.refusals)
      if (plan.roster.get(id)?.revision !== held.revision || !plan.roster.get(id)?.enabled) this.refusals.delete(id);
    const aims = new Map(enabled.map(t => [t.id, t.location.kind === "fixed" ? t.location.angle
      : plan.predictor.snapshot(t)?.center ?? undefined]));
    const ctx: VisitContext = {
      originNs: plan.originNs,
      aim: target => this.aimOf(target),
      stripAxisDeg: target => this.stripAxisDeg(target),
    };
    let entries: Entry[] = [];
    const firstId = this.nextVisitId;
    const planned = new Map<string, { stripAxisDeg?: number; distanceMm: number | null; inTour: boolean }>();
    const bindings: [number, Binding][] = [];
    for (const target of tourOrder(enabled, aims, this.deps.autoReorder?.() ?? true)) {
      const aim = ctx.aim(target);
      const held = this.refusals.has(target.id);
      const visit = held ? this.previousVisit(target.id) : targetVisit(target, this.nextVisitId, ctx);
      planned.set(target.id, {
        stripAxisDeg: ctx.stripAxisDeg?.(target),
        distanceMm: aim?.kind === "angles" ? aim.distanceMm : null,
        inTour: held || !!visit,
      });
      if (!visit) continue;
      entries.push({ target, visit, ...(held && { previous: true as const }) });
      if (held) continue;
      bindings.push([this.nextVisitId++, { id: target.id, revision: target.revision, generation: target.generation,
        steered: this.steering?.id === target.id }]);
    }
    this.planned = planned;
    const running = new Set(this.accepted?.visits.map(v => {
      const b = this.bindings.get(v.id!);
      return b && b.id + "@" + b.revision;
    }));
    const changed = new Set(enabled.filter(t => !running.has(t.id + "@" + t.revision)).map(t => t.id));
    for (const [id, binding] of bindings) {
      this.bindings.set(id, binding);
      this.deps.visitNamed?.(id, binding.id);
    }
    const refusedBefore = this.refusals.size;
    const jumps = this.deps.tourJumps?.() ?? {};
    const jumpsChanged = entries.length > 0 && !sameJumps(jumps, this.sentJumps);
    for (;;) {
      const fresh = entries.some(e => !e.previous);
      if (!fresh && !jumpsChanged && entries.length === (this.accepted?.visits.length ?? 0)) {
        if (this.refusals.size !== refusedBefore) this.publishRefusals();
        return;
      }
      const visits = entries.map(e => e.visit);
      const options = { repeat: true, ...jumps };
      try {
        const before = this.liveTracks();
        if (visits.length) await plan.lease.prepareVisits(visits, options);
        if (this.plan !== plan || this.stopped || this.abort?.signal.aborted) return;
        const live = this.liveTracks();
        if (visits.some(({ target: t }) => "track" in t && before.has(t.track) && !live.has(t.track))) {
          // Its steering or target went meanwhile, and the track with it.
          this.tourDue = true;
          return;
        }
        if (visits.length) await plan.lease.visits(visits, options);
        else plan.lease.halt();
        this.sentJumps = jumps;
        break;
      } catch (error) {
        const name = refusalName(error);
        if (name === "Superseded" || this.abort?.signal.aborted) return;
        const at = (error as { index?: unknown } | null)?.index;
        const entry = typeof at === "number" ? entries[at] : undefined;
        if (!entry) {
          for (const e of entries) if (!e.previous && changed.has(e.target.id)) this.hold(e.target, name);
          if (this.refusals.size === refusedBefore) this.publish({ fault: name, faultDetail: null });
          else this.publishRefusals();
          return;
        }
        if (!entry.previous) this.hold(entry.target, name);
        else this.refusals.get(entry.target.id)?.refusal && delete this.refusals.get(entry.target.id)!.refusal.flyingPrevious;
        const previous = !entry.previous && this.previousVisit(entry.target.id);
        entries = previous ? entries.map(e => e === entry ? { target: e.target, visit: previous, previous: true } : e)
          : entries.filter(e => e !== entry);
      }
    }
    const sent = { visits: entries.map(e => e.visit), changed, firstId, targets: new Map(enabled.map(t => [t.id, t])) };
    if (entries.some(e => !e.previous)) this.pending.push(sent);
    else {
      this.accepted = sent;
      this.pending = [];
    }
    this.forgetBindings();
    if (this.refusals.size !== refusedBefore) this.publishRefusals();
  }

  /** Forgets the oldest visits that no list still flies or awaits. IDs ascend in insertion order. */
  private forgetBindings() {
    const kept = new Set([this.accepted, ...this.pending].flatMap(sent => sent?.visits.map(v => v.id!) ?? []));
    for (const id of this.bindings.keys()) {
      if (this.bindings.size <= MAX_BINDINGS) break;
      if (!kept.has(id)) this.bindings.delete(id);
    }
  }

  /** The visit of a target in the running tour. */
  private previousVisit(id: string): Visit | undefined {
    return this.accepted?.visits.find(v => this.bindings.get(v.id!)?.id === id);
  }

  private hold(target: Target, name: string) {
    this.refusals.set(target.id, { revision: target.revision, refusal: {
      fault: name, keys: refusedKeys(target, this.accepted?.targets.get(target.id), name),
      ...(this.previousVisit(target.id) && { flyingPrevious: true }),
    } });
  }

  private refusalFaults(): RollingTelemetry["faults"] {
    return Object.fromEntries([...this.refusals].map(([id, held]) => [id, held.refusal]));
  }

  private publishRefusals() {
    const faults = Object.fromEntries(Object.entries(this.state.faults).filter(([, f]) => f.fault === STARVED.fault));
    this.publish({ faults: { ...faults, ...this.refusalFaults() } });
  }

  /** Re-plans when a measured strip axis or a vergence distance moved. */
  private replanIfMoved(target: Target) {
    const used = this.planned.get(target.id);
    if (!used || this.refusals.has(target.id) || this.steering?.id === target.id) return;
    const axis = this.stripAxisDeg(target);
    const axisMoved = axis !== undefined && (used.stripAxisDeg === undefined || Math.abs(axis - used.stripAxisDeg) >= AXIS_STEP_DEG);
    const aim = target.location.kind === "fixed" ? target.location.angle : undefined;
    const distance = aim ? this.distanceOf(target, aim) : used.distanceMm;
    if (!axisMoved && distance === used.distanceMm) return;
    const wait = this.lastReplanMs + AXIS_REPLAN_MS - performance.now();
    if (wait <= 0) this.sendTour();
    else this.replanTimer ??= setTimeout(() => this.sendTour(), wait);
  }

  /** A tracked target joins the tour; a strip re-plans when its axis turns. */
  private trackObserved(target: Target, estimate: Estimate | undefined) {
    if (!this.plan || this.refusals.has(target.id) || this.steering?.id === target.id || target.location.kind !== "track") return;
    if (estimate?.status !== "tracked" || !estimate.center) return;
    const used = this.planned.get(target.id);
    if (used && !used.inTour) this.sendTour();
    else if (target.program.kind === "strip") this.replanIfMoved(target);
  }

  // ---- motion records -------------------------------------------------------------

  private exposed(record: ExposureRecord) {
    const plan = this.plan;
    if (!plan || record.visitId === null) return;
    const binding = this.bindings.get(record.visitId);
    if (!binding) return;
    let faults = this.state.faults;
    let fault = this.state.fault;
    const flown = this.pending.findLastIndex(sent => sent.firstId <= record.visitId!);
    if (flown >= 0) {
      this.accepted = this.pending[flown];
      this.pending = this.pending.slice(flown + 1);
      faults = this.refusalFaults();
      if (!this.standing) fault = null;
    }
    const target = plan.roster.get(binding.id);
    const eyes = record.cameras.filter((c): c is Eye => c === "L" || c === "R");
    const ok = record.status === "Ok";
    const skipped = record.status === "Skipped";
    const streak = skipped ? (this.skipStreaks.get(binding.id) ?? 0) + 1 : ok ? 0 : this.skipStreaks.get(binding.id) ?? 0;
    this.skipStreaks.set(binding.id, streak);
    if (streak >= STARVED_ROUNDS) faults = { ...faults, [binding.id]: STARVED };
    else if (ok && faults[binding.id]?.fault === STARVED.fault) {
      faults = { ...faults };
      delete faults[binding.id];
    }
    const update: Partial<RollingTelemetry> = {
      visits: this.state.visits + 1, skipped: this.state.skipped + (skipped ? 1 : 0), faults, fault,
      faultDetail: fault ? this.state.faultDetail : null,
      targetId: binding.id,
    };
    if (typeof record.jumpUs === "number") {
      const strayRad = record.strayRad ?? this.state.hops?.[binding.id]?.strayRad ?? 0;
      const kept = Object.entries(this.state.hops ?? {}).filter(([id]) => plan.roster.get(id));
      update.hops = { ...Object.fromEntries(kept), [binding.id]: { jumpUs: record.jumpUs, strayRad, bound: record.jumpBound, residual: visitResidual(record, strayRad, eyes, this.deps) } };
    }
    if (target && target.revision !== binding.revision) {
      // A refused edit flies the target's last applied visit: its rate and
      // frames still count.
      update.exposures = [...this.state.exposures.slice(1 - RECENT_EXPOSURES), {
        id: target.id, revision: binding.revision, record: summary(record), eyes, paired: eyes.length === 2,
      }];
    } else if (target) {
      for (const eye of eyes) if (eyeRecord(record, eye)) this.latest.set(eye + target.id, record);
      const trackLost = trackAgeExceeded(target, record, eyes);
      const exposure: TargetExposure = {
        id: target.id, revision: target.revision, record: summary(record), eyes, paired: eyes.length === 2,
        ...(binding.steered && { steered: true }),
        ...(trackLost && { trackLost: true }),
        gain: plan.gains.forVisit(target),
      };
      const angles: ExposureContext["angles"] = {};
      for (const eye of eyes) {
        const intended = eyeRecord(record, eye)?.intended;
        if (intended) angles[eye] = intended.angles;
      }
      const clockReady = this.deps.wideClockReady?.() ?? false;
      if (ok && !trackLost && target.autoVergence && target.program.kind === "object") {
        const crop = this.objectCrop(plan, target, record, eyes, clockReady);
        if (crop) exposure.wideVergence = crop;
      }
      if (ok && !trackLost) plan.vergence.marker({ exposure, target, angles }, clockReady);
      update.exposures = [...this.state.exposures.slice(1 - RECENT_EXPOSURES), exposure];
      update.vergence = plan.vergence.telemetry();
    }
    this.publish(update);
  }

  private objectCrop(plan: Plan, target: Target, record: ExposureRecord, eyes: Eye[], clockReady: boolean) {
    const { stereoProjection: projection, wide } = this.deps;
    if (!clockReady || !projection || !wide?.field) return;
    const midpointUs: Partial<Record<Eye, number>> = {};
    const mirrorUs: Partial<Record<Eye, number>> = {};
    for (const eye of eyes) {
      const e = eyeRecord(record, eye);
      if (e?.riseNs == null || e.fallNs == null) return;
      midpointUs[eye] = Number((e.riseNs + e.fallNs) / 2000n);
      mirrorUs[eye] = Number(e.riseUs + e.fallUs) / 2;
    }
    const estimate = plan.predictor.snapshot(target);
    return wideVergenceCrop({
      midpointUs,
      mirrorAngle: eye => {
        const volts = mirrorVolts(record, eye, mirrorUs[eye]!);
        return volts && this.deps.V2A[eye](volts);
      },
      aim: atUs => predictedAngle(target, estimate, atUs),
      tracked: target.location.kind === "track",
    }, projection, wide.field);
  }

  /** The mirrors stand until the next Start, so nothing is left to send them a tour. */
  private halted(stoppedBy: string | null) {
    this.stand(stoppedBy);
    this.abort?.abort();
  }

  private standing?: ReturnType<typeof setInterval>;
  /** Shows why no tour flies, until the next Start. */
  private stand(stoppedBy: string | null) {
    let ready = stoppedBy ? TOUR_STALLED : TOUR_WAITING, since = stoppedBy ? stoppedTitle(stoppedBy) : WAITING;
    const show = () => {
      const block = this.deps.haltBlock?.();
      if (block) ready = TOUR_WAITING, since = block === OUTPUT_OFF ? WAITING : WAITING_LINK;
      const fault = !block ? ready : block === OUTPUT_OFF ? TOUR_HALTED : TOUR_LINK_LOST;
      if (fault !== this.state.fault) this.publish({ fault, faultDetail: block ? null : since });
    };
    clearInterval(this.standing);
    this.standing = setInterval(show, STAND_MS);
    show();
  }

  private faulted(fault: LeaseFault) {
    if (endsPrograms(fault)) return this.halted(plannerStop(fault));
    const name = fault.source === "planner" || fault.kind === "refused" ? fault.detail || fault.kind : fault.kind;
    const pending = this.pending.at(-1);
    if (fault.source === "planner" && fault.kind === "plan" && pending) {
      // The planner dropped the new list and keeps the running one; send it
      // again with the refused target on its last applied visit.
      this.pending = this.pending.slice(0, -1);
      const refused = fault.index === null ? undefined : this.bindings.get(pending.visits[fault.index]?.id ?? -1);
      const targets = refused ? [refused.id] : [...pending.changed];
      for (const id of targets) {
        const target = pending.targets.get(id);
        if (target) this.hold(target, name);
      }
      this.sendTour();
      this.publishRefusals();
      return;
    }
    if (fault.source === "planner" && fault.kind === "lead") {
      clearTimeout(this.replanTimer);
      this.replanTimer = undefined;
      this.stopped = true;
      this.publish({ fault: TOUR_STOPPED, faultDetail: null });
      return;
    }
    this.faultEvents[name] = (this.faultEvents[name] ?? 0) + 1;
    // An underrun is logged once, from the probe's counter.
    if (!(fault.source === "controller" && fault.kind === "underrun")) this.faultLog.note(name);
    this.publish({ fault: name, faultDetail: fault.detail || null, ...(this.state.motion && { motion: { ...this.state.motion, faults: { ...this.faultEvents } } }) });
  }

  private health(probe: MotionProbe | null | undefined): MotionHealth | undefined {
    if (!probe) return;
    const { maxUs, prepareMaxUs, trialMaxUs } = probe.planning;
    this.planningPeakUs = Math.max(this.planningPeakUs, maxUs, prepareMaxUs, trialMaxUs);
    const { underruns, lateRetries, replans, restarts } = probe;
    const base = this.counterBase ??= { underruns, lateRetries, replans, restarts };
    const last = this.lastCounters ?? base;
    this.faultLog.note("underrun", underruns - last.underruns);
    this.faultLog.note("restart", restarts - last.restarts);
    this.faultLog.tick();
    this.lastCounters = { underruns, restarts };
    return {
      profile: probe.profile, lanes: probe.lanes.map(l => l.state), underruns: underruns - base.underruns,
      lateRetries: lateRetries - base.lateRetries, replans: replans - base.replans, restarts: restarts - base.restarts,
      planningMaxUs: this.planningPeakUs, leadUs: probe.planning.leadUs, faults: { ...this.faultEvents },
    };
  }

  private async execute(roster: TargetRoster, signal: AbortSignal, started: (result: MultiFoveaResult) => void) {
    const deps = this.deps;
    const cameras: Undo[] = [], motion: Undo[] = [];
    const errors: string[] = [];
    let previewsHeld = false, fault = false;
    try {
      previewsHeld = true;
      await deps.acquirePreviews();
      signal.throwIfAborted();
      const hold = holdTriggeredCameras(deps.leases);
      cameras.push(() => hold.restoreOrThrow());
      const { L, R } = await armVisitCameras(hold, deps.leases, signal);
      const gains = new RollingGains(deps.leases, deps.gains ?? foveaGains(deps.leases));
      await gains.apply(gains.minimum(roster.list()));
      signal.throwIfAborted();
      fault = true;
      const { lease, release } = await deps.acquireMotion(() => {
        this.refusals.clear();
        this.sendTour();
      });
      motion.push(release);
      fault = false;
      signal.throwIfAborted();
      const predictor = new TargetPredictor();
      const vergence = new RollingVergence(deps.baselineMm, deps.stereoProjection, deps.wide?.field);
      vergence.sync(roster);
      lease.setReadout({ L: L.budget.readoutUs + L.budget.guardUs, R: R.budget.readoutUs + R.budget.guardUs });
      const plan: Plan = { lease, roster, predictor, vergence, gains, originNs: hostNowNs() };
      plan.tracks = deps.wide && new RollingTracks(deps.wide, roster, predictor,
        (t, source) => this.attachTrack(lease, t, source), t => this.feedParams(t), (t, e) => this.trackObserved(t, e));
      this.plan = plan;
      const unsubscribe = [lease.onExposure(record => this.exposed(record)), lease.onFault(f => this.faulted(f))];
      motion.push(() => unsubscribe.forEach(off => off()));
      if (deps.haltBlock?.() || lease.halted) this.halted(lease.stoppedBy);
      signal.throwIfAborted();
      if (plan.tracks) {
        const tracks = plan.tracks;
        motion.push(() => tracks.dispose());
        tracks.sync();
      }
      // Opens this tour's window on the probe's maxima and counters.
      this.health(deps.probe?.());
      this.planningPeakUs = 0;
      const timer = setInterval(() => {
        this.publish({ motion: this.health(deps.probe?.()) });
      }, HEALTH_MS);
      motion.push(() => clearInterval(timer));
      const enabled = roster.list().filter(t => t.enabled);
      if (enabled.length) {
        // A refusal from rest names the fault; nothing is running yet.
        await this.sendTour();
        signal.throwIfAborted();
        if (!this.pending.length && !this.accepted && (this.refusals.size || this.state.fault))
          throw new Error(Object.values(this.state.faults)[0]?.fault ?? this.state.fault ?? "Tour refused");
      }
      this.publish({ phase: "running", tracks: this.tracks(), vergence: vergence.telemetry(), motion: this.health(deps.probe?.()) });
      started({ ok: true });
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    } catch (error) {
      if (!signal.aborted || !(error instanceof Error && error.name === "AbortError"))
        errors.push(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(this.replanTimer);
      this.replanTimer = undefined;
      guarded("multi-fovea", () => this.clearSteering());
      this.plan = undefined;
      this.publish({ phase: "stopping" });
      const unwind = async (undos: Undo[], faults: boolean) => {
        for (const undo of undos.reverse()) {
          try { await undo(); }
          catch (error) { fault ||= faults; errors.push(String(error)); }
        }
      };
      await unwind(motion, true);
      await unwind(cameras, true);
      this.bindings.clear();
      this.trackIds.clear();
      this.latest.clear();
      this.skipStreaks.clear();
      this.accepted = undefined;
      this.pending = [];
      this.refusals.clear();
      this.joined.clear();
      this.stopped = false;
      this.planningPeakUs = 0;
      this.counterBase = this.lastCounters = undefined;
      this.faultLog.reset();
      this.faultEvents = {};
      const error = errors.join(", ") || null;
      this.publish({ phase: fault ? "fault" : "idle", available: !fault, targetId: null, tracks: [], vergence: [],
        motion: undefined, error });
      if (previewsHeld && !fault && !this.closing) deps.releasePreviews();
      if (error) report("multi-fovea", error, "error");
      started(failure(error ?? "Stopped before the first visit"));
    }
  }
}
