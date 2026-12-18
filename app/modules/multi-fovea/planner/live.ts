// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { Protocol } from "core/Controller";
import { deepEqual } from "@lib/store-patch";
import { assignMonoEyes } from "./mono";
import { EventEmitter, once } from "node:events";
import { BASELINE_LPF_HZ, origin } from "@lib/controller-codec";
import { mirrorBaseline, type MirrorDynamicsDecision } from "@lib/mirror-dynamics";
import type { CalibratedTriple, watchMirrorDynamics } from "@orchestrator/calibration";
import { voltageMaps } from "./dynamics/periodic";
import { dynamicsStatus, ShadowMonitor, type Comparison } from "./dynamics/shadow";
import { report, type ReportLevel } from "@orchestrator/diagnostics";
import type { Controller } from "@orchestrator/controller";
import { controllerNode } from "@orchestrator/controller-node";
import type { CameraLease } from "@orchestrator/registry";
import { hostNowNs, pingControllerOffset } from "@orchestrator/time-align";
import { probeVisits, type VisitStatus } from "@orchestrator/visit-controller";
import { STEERING_TIMEOUT_MS, MAX_EXPOSURE_OFFSET_US, type SteeringInput, EXPOSURE_TOLERANCE_US as toleranceUs,
  idleRolling, type FixedStripAxisInput, type GainObservation, type MultiFoveaResult, type RollingTelemetry, type StereoObservation } from "../contract";
import { RollingVergence, type StereoProjection } from "./vergence";
import type { FoveaGains } from "../contract";
import { checkGains, foveaGains, RollingGains } from "./gains";
import { previewExposure } from "./associations";
import type { VisitJournal } from "./journal";
import type { MultiTrackResult } from "core/Tracker";
import { RollingTracks, checkTrack, type WideSource, type WideTrackStamp } from "./tracking";
import { amplitudeCeiling, scanAmplitudeLimit, type ScanLimitRequest } from "./scan-limit";
import { LoopMonitor, throughExposure } from "./paths";
import { VisitLoop, type PlannedVisit, type VisitRig } from "./loop";
import { DEFAULT_TOUR_ORDER_METRICS, type TourOrderMetric } from "./order";
import { TargetPredictor } from "./prediction";
import { calibratedMirrorTiming, calibratedMotion, calibratedRig, expectedMirrorTiming, minimumTrackAgeMs, type Eye } from "./rig";
import { ROLLING_LIMITS } from "./defaults";
import { armVisitCamera, primeVisitCameras, rearmVisitCameras, restoreVisitCamera, snapshotVisitCamera } from "./rig-cameras";
import { ramp, heldPose } from "./rig-poses";
import { runVisitPasses } from "./rolling";
import { TargetRoster, type Target, type TargetDefinition } from "./targets";

const eyes = ["L", "R"] as const;
type Undo = () => Promise<void>;
const maxSkewUs = 100;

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

interface LiveRig {
  dynamics?: {
    inputs: CalibratedTriple["inputs"];
    watch(controller: Controller, settings: Awaited<ReturnType<Controller["visitSettings"]>>,
          invalidate: () => void): ReturnType<typeof watchMirrorDynamics>;
  };
  controller(): Controller | null;
  leases: Record<Eye, CameraLease>;
  A2V: VisitRig["motion"]["A2V"];
  V2A?: VisitRig["V2A"];
  autoReorder?: () => boolean;
  exposureOffsetUs?: () => number | null;
  baselineMm: number;
  gains?: FoveaGains;
  wide?: WideSource;
  stereoProjection?: StereoProjection;
  busy(): string | null;
  acquirePreviews(): Promise<void>;
  releasePreviews(): void;
  recording(metadata: Record<string, unknown>): VisitJournal;
  finishRecording(): Promise<void>;
  publishScanDefaults?(motion: VisitRig["motion"]): void;
  publish(status: RollingTelemetry): void;
}

function checkTrackAge({ id, location, program, eyes }: TargetDefinition, rig?: VisitRig) {
  if (location.kind !== "track") return;
  const minMs = minimumTrackAgeMs(program, rig, eyes);
  if (location.maxAgeUs < minMs * 1000)
    throw new Error(id + ": set maximum track age to at least " + minMs + " ms for this visit");
}

function liveRoster(targets: TargetDefinition[], wide?: WideSource, gains?: FoveaGains) {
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
      const right = program.rightExposureUs ?? program.exposureUs;
      if (target.camera?.linked && right !== program.exposureUs) throw new Error("Linked exposures must match");
      if ([program.exposureUs, right].some(us => us < limits.minExposureUs || us > limits.maxExposureUs))
        throw new Error("Object exposure outside live limits");
    } else {
      if (program.kind !== "ring" && program.kind !== "strip") throw new Error("Invalid scan program");
      const { scan_hz, scan_amp } = program.profile;
      if (scan_hz < limits.minHz || scan_hz > limits.maxHz || scan_amp > amplitudeCeiling(wide?.field, eyes))
        throw new Error("Scan frequency or amplitude outside live limits");
    }
  }
  const roster = new TargetRoster();
  roster.sync(targets);
  return roster;
}

function preflight(roster: TargetRoster, rig: VisitRig, limits: VisitStatus) {
  // Exercise camera timing and program limits before any measurements exist.
  // The live planner checks actual predicted travel before each reservation.
  const targets = roster.list();
  for (const target of targets) checkTrackAge(target, rig);
  const sample = new TargetRoster();
  sample.sync(targets.map(t => t.location.kind === "track"
    ? { ...t, location: { kind: "fixed", angle: { x: 0, y: 0 } } } : t));
  const loop = new VisitLoop(sample, new TargetPredictor(), {
    ...rig, autoReorder: undefined, vergenceDistance: undefined, steering: undefined,
  });
  while (loop.nextPass <= 2) {
    const turn = loop.next(0);
    if (!turn) return; // Empty or all disabled. Enabling a target runs preflight again.
    if (turn.kind === "skipped") throw new Error(turn.targetId + ": " + turn.reason);
    const { schedule } = turn;
    if (schedule.endUs - schedule.startUs > limits.maxDurationUs ||
        schedule.markers.length > limits.maxMarkers || turn.motion.samples.length > limits.maxSamples)
      throw new Error(turn.target.id + ": visit exceeds controller capacity");
  }
}

function failure(e: unknown, level?: ReportLevel): MultiFoveaResult {
  const reason = e instanceof Error ? e.message : String(e);
  if (level) report("multi-fovea", reason, level);
  return { ok: false, reason };
}

function exposureOffset(value: number | null) {
  if (value !== null && (!Number.isSafeInteger(value) || Math.abs(value) > MAX_EXPOSURE_OFFSET_US))
    throw new Error(`Exposure offset must be a whole number within ±${MAX_EXPOSURE_OFFSET_US} µs`);
  return value;
}

export class RollingSession {
  private state = idleRolling();
  private shadow?: ShadowMonitor;
  private comparison?: Comparison;

  mirrorLoop() {
    const loop = this.loop.read();
    if (loop && this.comparison?.periodUs === loop.periodUs)
      loop.predictedXY = this.comparison.result?.preview;
    return loop;
  }
  private orderMetrics = DEFAULT_TOUR_ORDER_METRICS;
  readonly loop = new LoopMonitor();
  private readonly latest = new Map<string, PlannedVisit>();

  get startedVisits() { return this.latest.values(); }
  private readonly edits = new EventEmitter();
  private abort?: AbortController;
  private done?: Promise<void>;
  private plan?: { roster: TargetRoster; rig: VisitRig; limits: VisitStatus; tracks?: RollingTracks; vergence: RollingVergence; gains: RollingGains };
  private rejectedEdit?: string;
  private lastTrackUpdate = 0;
  private closing = false;
  private steering?: SteeringInput;
  private readonly fixedStripAxes = new WeakMap<Target, { angleDeg: number; receivedMs: number }>();
  private releaseTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: LiveRig) {
    this.publish({ available: true, orderMetrics: [...this.orderMetrics] });
  }

  get phase() { return this.state.phase; }

  private publish(update: Partial<RollingTelemetry>) {
    this.state = { ...this.state, ...update };
    this.state.loopHz = this.phase === "running" ? this.loop.rateHz : null;
    this.deps.publish(this.state);
  }

  private assignEyes(targets: TargetDefinition[]) {
    if (!Array.isArray(targets) || targets.length > ROLLING_LIMITS.maxTargets)
      throw new Error(`Expected a list of at most ${ROLLING_LIMITS.maxTargets} targets`);
    const tracks = this.tracks();
    const aims = new Map(targets.map(target => {
      const previous = this.plan?.roster.get(target.id);
      const steering = previous && this.plan?.rig.steering?.(previous);
      const track = tracks.find(track => track.id === target.id);
      const aim = deepEqual(previous?.location, target.location) ? steering ?? track?.angle : undefined;
      return [target.id, aim ?? undefined];
    }));
    const assigned = assignMonoEyes(targets, this.deps.wide?.field, aims, this.deps.autoReorder?.() ?? true);
    const edits = [...assigned].filter(([id, eye]) => targets.find(target => target.id === id)?.eyes !== eye);
    const monoAssignments = edits.length ? Object.fromEntries(edits) : undefined;
    const normalized = targets.map(target => {
      const eyes = assigned.get(target.id);
      return eyes && eyes !== target.eyes ? { ...target, eyes } : target;
    });
    return { targets: normalized, result: monoAssignments ? { ok: true, monoAssignments } as const : { ok: true } as const };
  }

  async start(targets: TargetDefinition[]): Promise<MultiFoveaResult> {
    if (this.closing || this.phase !== "idle") return failure("Rolling session unavailable", "warning");
    const busy = this.deps.busy();
    if (busy) return failure(busy, "warning");
    const controller = this.deps.controller();
    if (!controller?.connected)
      return failure("Connect the controller", "warning");
    let roster: TargetRoster;
    let assignment: ReturnType<RollingSession["assignEyes"]>;
    try {
      assignment = this.assignEyes(targets);
      targets = assignment.targets;
      roster = liveRoster(targets, this.deps.wide, this.deps.gains);
      for (const target of roster.list()) {
        // An automatic ring's minimum depends on the controller and armed cameras.
        if (target.program.kind !== "ring" || !target.program.autoTiming) checkTrackAge(target);
      }
    } catch (error) { return failure(error, "warning"); }
    this.rejectedEdit = undefined;
    this.abort = new AbortController();
    this.publish({ ...idleRolling(), available: true, phase: "starting", targets, ...rosterRevisions(roster),
      triggerDelayUs: undefined, calibratedTriggerDelayUs: undefined, responseDelayUs: undefined, kinetics: undefined });
    const started = Promise.withResolvers<MultiFoveaResult>();
    this.done = this.execute(controller, roster, this.abort.signal, result => started.resolve(result.ok ? assignment.result : result));
    return started.promise;
  }

  scanAmplitudeLimit(input: ScanLimitRequest) {
    const { A2V, baselineMm, leases } = this.deps;
    const controller = this.deps.controller();
    const motion = this.plan?.rig.motion ?? calibratedMotion(A2V, baselineMm, controller?.trajectoryVoltageLimit,
      expectedMirrorTiming(controller?.serialNumber, leases));
    return scanAmplitudeLimit(input, motion, this.deps.wide?.field);
  }

  update(targets: TargetDefinition[]): MultiFoveaResult {
    if (this.phase !== "running" || !this.plan) return failure("No active rolling session", "warning");
    try {
      const assignment = this.assignEyes(targets);
      targets = assignment.targets;
      preflight(liveRoster(targets, this.deps.wide, this.deps.gains), this.plan.rig, this.plan.limits);
      this.plan.roster.sync(targets);
      this.rejectedEdit = undefined;
      this.latest.clear();
      this.shadow?.reset(this.state.passes);
      this.loop.resetPlot(this.state.passes);
      const aim = this.steering;
      if (aim && this.plan.roster.get(aim.id)?.revision !== aim.revision) this.clearSteering();
      this.plan.tracks?.sync(this.steering?.id);
      this.plan.vergence.sync(this.plan.roster);
      const id = this.state.targetId;
      const current = id && this.plan.roster.get(id);
      this.publish({ targets, ...rosterRevisions(this.plan.roster, this.state.eyeEnabledSince), tracks: this.tracks(), lastSkip: null,
        targetId: current && current.revision === this.state.revisions[current.id] ? current.id : null,
        vergence: this.plan.vergence.telemetry() });
      this.edits.emit("roster");
      return assignment.result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== this.rejectedEdit) report("multi-fovea", reason, "warning");
      this.rejectedEdit = reason;
      return { ok: false, reason };
    }
  }

  setExposureOffset(offsetUs: number | null): MultiFoveaResult {
    try {
      exposureOffset(offsetUs);
      if (this.phase === "idle") return { ok: true };
      const plan = this.plan;
      if (this.phase !== "running" || !plan) return failure("Wait for the rolling session to finish changing state");
      const triggerDelayUs = offsetUs ?? this.state.calibratedTriggerDelayUs ?? 0;
      if (triggerDelayUs === plan.rig.triggerDelayUs) return { ok: true };
      preflight(plan.roster, { ...plan.rig, triggerDelayUs }, plan.limits);
      this.shadow?.reset(this.state.passes);
      plan.rig.triggerDelayUs = triggerDelayUs;
      this.publish({ triggerDelayUs });
      return { ok: true };
    } catch (error) {
      return failure(error, "warning");
    }
  }

  setOrderMetrics(metrics: readonly TourOrderMetric[] | null): MultiFoveaResult {
    if (metrics !== null && (!Array.isArray(metrics) || !metrics.length || metrics.length > DEFAULT_TOUR_ORDER_METRICS.length ||
        new Set(metrics).size !== metrics.length ||
        !Array.from(metrics).every(metric => DEFAULT_TOUR_ORDER_METRICS.includes(metric))))
      return failure("Choose a nonempty ordered list of distinct tour metrics from " + DEFAULT_TOUR_ORDER_METRICS.join(", "));
    this.shadow?.reset(this.state.passes);
    this.orderMetrics = metrics === null ? DEFAULT_TOUR_ORDER_METRICS : Object.freeze(metrics.slice());
    if (this.plan) this.plan.rig.orderMetrics = this.orderMetrics;
    this.publish({ orderMetrics: [...this.orderMetrics] });
    return { ok: true };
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
    this.fixedStripAxes.delete(target);
    this.shadow?.reset(this.state.passes);
    this.steering = { id, revision, angle };
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => this.releaseSteering(), STEERING_TIMEOUT_MS);
    if (changed) {
      plan.tracks?.sync(id);
      plan.vergence.setManualTarget(id);
      this.publish({ tracks: this.tracks(), vergence: plan.vergence.telemetry() });
      this.edits.emit("roster");
    }
    return { ok: true };
  }

  private clearSteering() {
    clearTimeout(this.releaseTimer);
    this.steering = undefined;
    this.plan?.vergence.setManualTarget();
  }

  private releaseSteering() {
    this.clearSteering();
    if (!this.plan) return;
    this.plan.tracks?.sync();
    this.publish({ tracks: this.tracks(), vergence: this.plan.vergence.telemetry() });
  }

  reseed(id: string): MultiFoveaResult {
    const plan = this.plan;
    if (this.phase !== "running" || !plan?.tracks) return failure("No active rolling session", "warning");
    const target = plan.roster.get(id);
    if (!target?.enabled || target.location.kind !== "track") return failure("Select an active moving target", "warning");
    plan.roster.reseed(id, target.revision, target.location.roi);
    this.latest.delete(id);
    this.shadow?.reset(this.state.passes);
      this.loop.resetPlot(this.state.passes);
    if (this.steering?.id === id) this.clearSteering();
    plan.tracks.sync(this.steering?.id);
    plan.vergence.sync(plan.roster);
    this.publish({ ...rosterRevisions(plan.roster, this.state.eyeEnabledSince), tracks: this.tracks(), lastSkip: null,
      vergence: plan.vergence.telemetry() });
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
    return { ok: true };
  }

  observeGain({ id, revision, run, visit, marker, eye, luma }: GainObservation): MultiFoveaResult {
    const plan = this.plan;
    if (this.phase !== "running" || !plan) return failure("No active rolling session");
    const target = plan.roster.get(id);
    const exposure = this.state.exposures.find(e => e.id === id && e.revision === revision && e.run === run &&
      e.visit === visit && e.marker === marker && e.eyes.includes(eye));
    const gain = exposure?.gain?.[eye];
    if (!target?.enabled || target.revision !== revision || exposure?.steered || !gain ||
        !plan.gains.observe(target, eye, exposure.endUs, gain, luma)) return failure("No matching automatic gain exposure");
    return { ok: true };
  }

  observeStereo(observation: StereoObservation): MultiFoveaResult {
    const vergence = this.plan?.vergence;
    if (this.phase !== "running" || !vergence?.observe(observation)) return failure("No matching active exposure");
    this.publish({ vergence: vergence.telemetry() });
    return { ok: true };
  }

  private tracks() {
    return this.plan?.tracks?.telemetry(hostNowNs()) ?? [];
  }

  onTrackBatch(batch: MultiTrackResult, stamp: WideTrackStamp | null, clockIssue?: string | null) {
    if (!this.plan?.tracks || !this.state.targets.some(t => t.enabled && t.location.kind === "track")) return;
    this.plan.tracks.observe(batch, stamp, clockIssue);
    const now = performance.now();
    if (now - this.lastTrackUpdate >= 33) {
      this.lastTrackUpdate = now;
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
  }

  private async execute(controller: Controller, roster: TargetRoster, signal: AbortSignal,
                      started: (result: MultiFoveaResult) => void) {
    const deps = this.deps;
    const cameras: Undo[] = [], mirrors: Undo[] = [], session: Undo[] = [];
    const errors: string[] = [];
    let previewsHeld = false, fault = false;
    try {
      const link = controller.visitTransport();
      const probe = await probeVisits(link);
      if (!probe.closed) throw new Error("Visit controller already in use");
      signal.throwIfAborted();
      previewsHeld = true;
      await deps.acquirePreviews();
      signal.throwIfAborted();
      for (const eye of eyes) {
        const lease = deps.leases[eye];
        const old = snapshotVisitCamera(lease.camera);
        cameras.push(() => lease.reconfigure(() => restoreVisitCamera(lease.camera, old)));
      }
      await primeVisitCameras(deps.leases, signal);
      signal.throwIfAborted();
      if (deps.controller() !== controller || controllerNode().hasPositionInput)
        throw new Error("Controller changed or streams still active");
      const limits = await probeVisits(link);
      if (!limits.closed || limits.run !== probe.run) throw new Error("Visit ownership changed");
      fault = true;
      let settings = await controller.visitSettings();
      if (settings.lpf !== BASELINE_LPF_HZ) {
        if (!controller.enabled && settings.lpf > BASELINE_LPF_HZ) {
          await controller.setLPF(BASELINE_LPF_HZ);
          settings = await controller.visitSettings();
        }
        if (settings.lpf !== BASELINE_LPF_HZ)
          throw new Error("Cannot verify 120 Hz mirror filter");
      }
      fault = false;
      let decision: MirrorDynamicsDecision = mirrorBaseline("No paired mirror calibration");
      let journal: VisitJournal | undefined;
      const publishDynamics = (comparison?: Comparison) => {
        this.comparison = comparison;
        this.publish({ dynamics: dynamicsStatus(decision, comparison) });
        journal?.setDynamics({ execution: "baseline", decision, comparison });
      };
      if (deps.dynamics) {
        const watch = await deps.dynamics.watch(controller, settings, () => {
          decision = mirrorBaseline("Mirror calibration expired or changed");
          this.shadow?.reset(undefined, false);
          this.shadow = undefined;
          publishDynamics();
        });
        decision = watch.decision;
        session.push(async () => watch.dispose());
        if (decision.mode === "inhibited") {
          fault = true;
          publishDynamics();
          throw new Error(decision.reason);
        }
      }
      signal.throwIfAborted();
      const arm = async (eye: Eye) => {
        signal.throwIfAborted();
        return armVisitCamera(deps.leases[eye]);
      };
      const L = await arm("L"), R = await arm("R");
      signal.throwIfAborted();
      const gains = deps.gains ?? foveaGains(deps.leases);
      const timing = calibratedMirrorTiming(controller.serialNumber, settings.lpf, L.serial, R.serial);
      const rig = calibratedRig(deps.A2V, deps.baselineMm, { L: L.budget, R: R.budget }, link.dv, timing);
      const calibratedTriggerDelayUs = timing?.triggerDelayUs;
      rig.triggerDelayUs = exposureOffset(deps.exposureOffsetUs?.() ?? null) ?? calibratedTriggerDelayUs ?? 0;
      rig.responseDelayUs = timing?.responseDelayUs;
      if (timing) rig.motion.handoffAdvanceUs = Math.min(Protocol.Limits.MIRROR_LEAD_US, timing.responseDelayUs);
      rig.kinetics = timing?.kinetics;
      rig.V2A = deps.V2A;
      rig.parallelMonoVisits = true;
      rig.autoReorder = deps.autoReorder ?? (() => true);
      rig.orderMetrics = this.orderMetrics;
      rig.preparationUs = ROLLING_LIMITS.preparationUs;
      rig.objectSettleUs = ROLLING_LIMITS.objectSettleUs;
      if (rig.motion.handoffAdvanceUs) rig.shortObjectSettleUs = 3_000;
      rig.field = deps.wide?.field;
      preflight(roster, rig, limits);
      const clock = await pingControllerOffset(() => controller.readTimestamp(), { n: 20 });
      if (clock.jitterNs > 1_000_000n || eyes.some(eye =>
        (deps.leases[eye].camera.clockCalibration?.jitterNs ?? 1_000_000n) >= 1_000_000n))
        throw new Error("Unstable controller or camera clocks");
      controller.setClockOffsetNs(clock.offsetNs);
      signal.throwIfAborted();
      const previous = controller.enabled ? heldPose(limits) : origin;
      const drive = controllerNode().lease("visit");
      mirrors.push(() => drive.release());
      await drive.energize();
      mirrors.push(async () => {
        try {
          const held = await probeVisits(link);
          if (!held.closed) throw new Error("Cannot confirm visit release");
          await ramp(controller, heldPose(held), previous, rig);
        } catch (error) {
          await drive.release();
          throw error;
        }
      });
      await ramp(controller, previous, origin, rig);
      signal.throwIfAborted();
      rig.orderMetrics = this.orderMetrics;
      const { A2V: _calibration, ...motion } = rig.motion;
      journal = deps.recording({ controller: { ...settings, serialNumber: controller.serialNumber },
        triggerDelayUs: rig.triggerDelayUs, calibratedTriggerDelayUs, responseDelayUs: rig.responseDelayUs, kinetics: rig.kinetics,
        orderMetrics: rig.orderMetrics, clock, L, R, gains, limits: { ...motion, field: rig.field } });
      session.push(deps.finishRecording);
      publishDynamics();
      const inputs = deps.dynamics?.inputs;
      if (decision.mode === "qualified" && inputs) {
        this.shadow = new ShadowMonitor(decision, rig.motion, () => voltageMaps(inputs), publishDynamics);
      }
      let offsetNs: bigint | null = controller.clockOffsetNs;
      journal.setRollingClock({ offsetNs, toleranceUs, maxSkewUs });
      const predictor = new TargetPredictor();
      const tracks = deps.wide && new RollingTracks(deps.wide, roster, predictor, journal);
      if (tracks) {
        session.push(async () => tracks.dispose());
        tracks.sync();
      }
      const vergence = new RollingVergence(deps.baselineMm, deps.stereoProjection, journal, rig.field);
      vergence.sync(roster);
      rig.steering = target => {
        const aim = this.steering;
        if (aim && aim.id === target.id && aim.revision === target.revision)
          return aim.angle ?? undefined;
      };
      rig.vergenceDistance = (target, maxAimX) => vergence.distance(target, maxAimX);
      rig.fixedStripAxis = target => {
        const observation = this.fixedStripAxes.get(target);
        if (observation && performance.now() - observation.receivedMs <= 500) return observation.angleDeg;
      };
      const rollingGains = new RollingGains(deps.leases, gains);
      this.plan = { roster, rig, limits, tracks, vergence, gains: rollingGains };
      deps.publishScanDefaults?.(rig.motion);
      this.publish({ vergence: vergence.telemetry(), triggerDelayUs: rig.triggerDelayUs,
        calibratedTriggerDelayUs, responseDelayUs: rig.responseDelayUs, kinetics: rig.kinetics });
      const skipReasons = new WeakMap<Target, string>();
      await runVisitPasses({
        link, rig, roster, journal, signal, toleranceUs, gains: rollingGains,
        bankFixedVisits: true,
        rearmCameras: timing && L.timedSupported && R.timedSupported
          ? timedUs => rearmVisitCameras(deps.leases, timedUs) : undefined,
        predictor, passes: 0xffffffff,
        waitForEdit: () => once(this.edits, "roster", { signal }),
        onStarted: (turn, atUs, banked, parallel) => {
          if (signal.aborted) return;
          const current = controller.clockCalibrated ? controller.clockOffsetNs : null;
          if (offsetNs !== current) {
            offsetNs = current;
            journal.setRollingClock(offsetNs === null ? null : { offsetNs, toleranceUs, maxSkewUs });
          }
          const targetId = roster.get(turn.target.id) === turn.target ? turn.target.id : null;
          if (targetId && !this.steering && !parallel) this.shadow?.start(turn);
          else this.shadow?.reset(turn.pass);
          skipReasons.delete(turn.target);
          if (turn.schedule.directHandoff) {
            for (const [id, previous] of this.latest) {
              const sharesEye = turn.target.eyes === "stereo" || previous.target.eyes === "stereo" ||
                turn.target.eyes === previous.target.eyes;
              if (sharesEye && previous.schedule.endUs > turn.schedule.startUs &&
                  previous.schedule.startUs + previous.motion.handoff.tOffsetUs === turn.schedule.startUs)
                this.latest.set(id, throughExposure(previous));
            }
          }
          if (targetId) this.latest.set(targetId, turn);
          this.loop.start(turn, atUs, targetId !== null, banked, parallel);
          const lastSkip = this.state.lastSkip?.targetId === turn.target.id ? null : this.state.lastSkip;
          this.publish({ phase: "running", targetId, tracks: this.tracks(), activeOrderMetrics: turn.orderMetrics?.slice(),
            visits: this.state.visits + 1, passes: turn.pass, lastSkip });
          started({ ok: true });
        },
        onMarker: (event, turn) => {
          if (signal.aborted) return;
          const exposure = previewExposure(event, turn, offsetNs ?? 0n, maxSkewUs);
          if (!exposure) return;
          if (roster.get(exposure.id)?.revision === exposure.revision) {
            for (const eye of exposure.eyes) this.loop.expose(turn, eye, event.edges[eye]!);
            if (offsetNs !== null) vergence.marker(exposure, turn, event, rig.responseDelayUs, deps.wide?.clockReady?.());
          }
          if (offsetNs === null) return;
          this.publish({ exposures: [...this.state.exposures.slice(-15), exposure], vergence: vergence.telemetry() });
        },
        onSkipped: ({ pass, targetId, reason }) => {
          if (signal.aborted) return;
          this.shadow?.reset(pass);
          this.loop.skipPass(pass);
          this.latest.delete(targetId);
          const target = roster.get(targetId);
          if (target?.enabled && skipReasons.get(target) !== reason) {
            skipReasons.set(target, reason);
            report("multi-fovea/visit", [target.label || targetId, reason].join(" · "), "warning");
          }
          this.publish({ skipped: this.state.skipped + 1, lastSkip: { targetId, reason }, tracks: this.tracks() });
        },
        onIdle: () => {
          if (signal.aborted) return;
          this.shadow?.reset();
          this.loop.reset();
          this.publish({ phase: "running", targetId: null, tracks: this.tracks(), activeOrderMetrics: undefined });
          started({ ok: true });
        },
      });
    } catch (error) {
      if (!signal.aborted || !(error instanceof Error && error.name === "AbortError"))
        errors.push(String(error));
    } finally {
      this.shadow?.reset(undefined, false);
      this.comparison = undefined;
      this.shadow = undefined;
      this.clearSteering();
      this.latest.clear();
      this.loop.reset();
      this.plan = undefined;
      this.publish({ phase: "stopping" });
      const unwind = async (undos: Undo[], faults: boolean) => {
        for (const undo of undos.reverse()) {
          try { await undo(); }
          catch (error) { fault ||= faults; errors.push(String(error)); }
        }
      };
      await unwind(mirrors, true);
      await unwind(session, false);
      await unwind(cameras, true);
      const error = errors.join(", ") || null;
      this.publish({ phase: fault ? "fault" : "idle", available: !fault, targetId: null,
        activeOrderMetrics: undefined, dynamics: undefined, tracks: [], vergence: [], error });
      if (previewsHeld && !fault && !this.closing) deps.releasePreviews();
      if (error) report("multi-fovea", error, "error");
      started(failure(error ?? "Stopped before the first visit"));
    }
  }
}
