// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import type { VisitGain } from "../contract";
import type { Point2d } from "core/Geometry";
import { deepEqual } from "@lib/store-patch";
import type { TargetForecast } from "../contract";
import { angularPose, type AnglePair, type Calibration } from "./angular";
import {
  bankReadyUs, DEFAULT_TOUR_ORDER_METRICS, planPassOrder, type PassOrder, type TourOrderMetric,
} from "./order";
import { selectRingJoin } from "./modes";
import { shortObjectSettle } from "./object";
import { inField, type RollingField } from "./field";
import type { VoltagePair } from "@modules/mirror-link/periodic";
import { compileVisitMotion, EntrySlewError, type MotionRequest } from "./motion";
import { freshTrackAt, predictedStripAxis, predictedVisitAngle, type Estimate, type TargetPredictor } from "./prediction";
import { framedStripAmplitude } from "./scan";
import { scheduleVisit, type ScheduleInput } from "./schedule";
import type { PassEntry, Target, TargetRoster } from "./targets";

export type VisitRig = Pick<ScheduleInput,
  "runOriginUs" | "entryUs" | "objectSettleUs" | "triggerDelayUs" | "kinetics" | "exitUs" | "preparationUs" | "cameras" | "strobeToleranceUs"
> & {
  responseDelayUs?: number;
  field?: RollingField;
  steering?: (target: Target) => Point2d | undefined;
  fixedStripAxis?: (target: Target) => number | undefined;
  vergenceDistance?: (target: Target, maxAimX: number) => number | null;
  initial: VoltagePair;
  V2A?: Calibration;
  autoReorder?: () => boolean;
  directHandoff?: boolean;
  parallelMonoVisits?: boolean;
  bankPollAllowanceUs?: number;
  uploadPreparationUs?: (target: Target) => number;
  shortObjectSettleUs?: number;
  orderMetrics?: readonly TourOrderMetric[];
  staticPass?: { entries?: readonly PassEntry[]; ringJoins: Map<string, number> };
  motion: Pick<MotionRequest,
    "baselineMm" | "shiftRad" | "A2V" | "voltageLimit" | "maxSlewVoltsPerMs" | "maxSamples" | "toleranceVolts" |
    "transferRampUs" | "handoffAdvanceUs"
  >;
  /** A2V is a fixed calibration snapshot for the lifetime of this loop. */
  cacheFixedMotion?: boolean;
};

export type PlannedVisit = {
  gain?: VisitGain;
  kind: "planned";
  pass: number;
  visit: number;
  target: Target;
  schedule: ReturnType<typeof scheduleVisit>;
  motion: ReturnType<typeof compileVisitMotion>;
  estimate: Estimate | undefined;
  forecast?: TargetForecast;
  autoReorder?: boolean;
  orderMetrics?: readonly TourOrderMetric[];
  steering?: Point2d;
  vergenceDistanceMm?: number | null;
};

export type SkippedVisit = {
  kind: "skipped";
  pass: number;
  visit: number;
  targetId: string;
  reason: string;
};

export type VisitTurn = PlannedVisit | SkippedVisit;

type CachedMotion = { key: unknown[]; motion: PlannedVisit["motion"] };
const fixedMotionVariants = 4;

function pairValues(pair?: VoltagePair) {
  return pair && [pair.left.x, pair.left.y, pair.right.x, pair.right.y];
}

function freezeMotion<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeMotion(child);
  }
  return value;
}

export class VisitLoop {
  private entries: readonly PassEntry[] = [];
  private index = 0;
  private servedAhead = new Set<PassEntry>();
  private pass = 0;
  private visit = 0;
  private preparedIndex = 0;
  private pending?: PlannedVisit;
  private acceptedOrder?: PassOrder;
  private passOrder?: PassOrder;
  private acceptedInPass = 0;
  private lastServed = new Map<string, { enabledSince: number; pass: number }>();
  private lastAcceptedId?: string;
  private autoReorder = false;
  private readonly fixedMotions = new Map<string, { target: Target; variants: CachedMotion[] }>();
  private orderMetrics = DEFAULT_TOUR_ORDER_METRICS;
  private angles: AnglePair;
  private predecessor?: {
    startUs: number;
    endUs: number;
    closeUs: number;
    bankReleasedUs: number;
    exposures: ScheduleInput["previous"];
    endpoint: VoltagePair;
    handoff?: PlannedVisit["motion"]["handoff"];
  };

  constructor(
    public readonly roster: TargetRoster,
    public readonly predictor: TargetPredictor,
    private readonly rig: VisitRig,
  ) {
    this.angles = angularPose(rig.initial, rig.motion.A2V, rig.V2A);
  }

  get nextPass(): number {
    return this.index === this.entries.length ? this.pass + 1 : this.pass;
  }

  isUnderserved(turn: PlannedVisit): boolean {
    const accepted = this.lastServed.get(turn.target.id);
    return turn.target.autoSelected === true && turn.target.location.kind === "track" &&
      (accepted?.enabledSince !== turn.target.enabledSince || accepted.pass < turn.pass - 1);
  }

  next(nowUs: number, observeAt?: (planAtUs: number) => void): VisitTurn | null {
    const turn = this.prepare(nowUs, observeAt);
    if (turn?.kind === "planned") this.accept(turn);
    return turn;
  }

  /** Speculatively extend a prepared fixed visit without changing the committed loop. */
  fork() {
    const fork = Object.assign(new VisitLoop(this.roster, this.predictor, this.rig), this);
    fork.lastServed = new Map(this.lastServed);
    fork.servedAhead = new Set(this.servedAhead);
    return fork;
  }

  nextInBank(nowUs: number) {
    this.openPass(nowUs, true);
    const entry = this.entries[this.index];
    const target = entry && this.roster.resolve(entry);
    if (this.rig.parallelMonoVisits && target && this.hasParallelCandidate(target, 1)) return;
    const step = this.plan(nowUs, false, true).next();
    if (!step.done) throw new Error("A banked visit requested a fresh observation");
    if (step.value?.kind === "planned") this.accept(step.value);
    return step.value;
  }

  /** Entries before the next stereo barrier, in the selected pass order. */
  hasParallelCandidate(target: Target, skip = 0) {
    return target.eyes !== "stereo" && !!this.monoEntries(target.eyes === "L" ? "R" : "L", skip).length;
  }

  monoEntries(eye: "L" | "R", skip = 0) {
    const entries: PassEntry[] = [];
    for (const entry of this.entries.slice(this.index + skip)) {
      const target = this.roster.resolve(entry);
      if (target?.eyes === "stereo") break;
      if (target?.eyes === eye && !this.servedAhead.has(entry)) entries.push(entry);
    }
    return entries;
  }

  parallelMate(target: Target) {
    if (target.eyes === "stereo" || target.location.kind !== "fixed" || this.monoEntries(target.eyes).length) return;
    const others = this.monoEntries(target.eyes === "L" ? "R" : "L");
    const mate = others.length === 1 ? this.roster.resolve(others[0]) : undefined;
    return mate?.location.kind === "fixed" ? mate : undefined;
  }

  planLaneEntry(entry: PassEntry, nowUs: number, visit: number, firstStartUs: number, extending: boolean, allowHandoff = false, preparationUs?: number) {
    this.visit = visit - 1;
    const step = this.plan(nowUs, true, extending, { entry, firstStartUs, preparationUs }, extending || allowHandoff).next();
    if (!step.done) throw new Error("A lane entry requested a separate observation deadline");
    if (step.value?.kind === "planned") this.accept(step.value);
    return step.value;
  }

  acceptParallel(first: PlannedVisit, additional: readonly { entry: PassEntry; turn: PlannedVisit }[],
                 startUs: number, endUs: number, closeUs: number, endpoint: VoltagePair, angles: AnglePair,
                 handoff?: PlannedVisit["motion"]["handoff"]) {
    this.accept(first);
    const predecessor = this.predecessor!;
    for (const { entry, turn } of additional) {
      this.pending = turn;
      this.accept(turn);
      this.servedAhead.add(entry);
      this.visit = Math.max(this.visit, turn.visit);
    }
    while (this.index < this.entries.length && this.servedAhead.delete(this.entries[this.index])) this.index++;
    const exposures = { ...predecessor.exposures };
    for (const { turn } of additional) {
      const eye = turn.target.eyes;
      if (eye !== "stereo") exposures[eye] = turn.schedule.nextPrevious[eye];
    }
    this.angles = angles;
    this.predecessor = { startUs, endUs, closeUs, bankReleasedUs: predecessor.bankReleasedUs, exposures, endpoint, handoff };
  }

  setBankReleasedUs(bankReleasedUs: number) {
    if (!this.predecessor) throw new Error("Missing bank endpoint");
    this.predecessor.bankReleasedUs = bankReleasedUs;
  }

  get bankReleasedUs() { return this.predecessor?.bankReleasedUs; }

  /** IDs written to the journal cannot belong to a subsequent retry. */
  reserveVisitIds(draft: VisitLoop) { this.visit = draft.visit; }

  accept(turn: PlannedVisit) {
    if (this.pending !== turn) throw new Error("Superseded visit");
    const { left, right } = turn.motion.samples.at(-1)!;
    this.angles = turn.motion.samples.at(-1)!.angles;
    const { startUs, endUs, markers, nextPrevious } = turn.schedule;
    const lastMarker = markers.at(-1)!;
    this.predecessor = {
      startUs, endUs,
      closeUs: startUs + lastMarker.tOffsetUs + lastMarker.pulseUs,
      bankReleasedUs: Math.max(startUs, this.predecessor?.closeUs ?? startUs),
      exposures: structuredClone(nextPrevious),
      handoff: this.rig.directHandoff ? turn.motion.handoff : undefined,
      endpoint: { left: { ...left }, right: { ...right } },
    };
    const { id } = turn.target;
    this.pending = undefined;
    // Skipped visits and rejected uploads never reach accept().
    this.lastServed.set(id, { enabledSince: turn.target.enabledSince, pass: turn.pass });
    this.lastAcceptedId = id;
    if (++this.acceptedInPass === this.entries.length) this.acceptedOrder = this.passOrder;
  }

  prepare(nowUs: number, observeAt?: (planAtUs: number) => void): VisitTurn | null {
    this.openPass(nowUs, false);
    const draft = this.plan(nowUs, !!observeAt);
    let step = draft.next();
    while (step.done !== true) {
      observeAt?.(step.value);
      step = draft.next(step.value);
    }
    return step.value;
  }

  async prepareRolling(nowUs: number, waitForPlan: (planAtUs: number) => Promise<number>, afterOrder?: () => Promise<number>,
                       allowHandoff = true, parallelBudget?: (target: Target, mate: Target) => number | undefined) {
    if (this.openPass(nowUs, true) && afterOrder) nowUs = await afterOrder();
    const draft = this.plan(nowUs, true, false, undefined, allowHandoff, parallelBudget);
    let step = draft.next();
    while (step.done !== true) {
      if (step.value > nowUs) nowUs = await waitForPlan(step.value);
      step = draft.next(nowUs);
    }
    return step.value;
  }

  /** Revisit an unqueued turn when camera timing changes during planning. */
  retryPreparation() {
    this.pending = undefined;
    this.index = this.preparedIndex;
  }

  private openPass(nowUs: number, live: boolean) {
    this.pending = undefined;
    if (this.index < this.entries.length) return false;
    const proof = this.rig.staticPass;
    this.entries = proof?.entries ?? this.roster.openPass();
    for (const [id, service] of this.lastServed)
      if (this.roster.get(id)?.enabledSince !== service.enabledSince) this.lastServed.delete(id);
    for (const [id, cached] of this.fixedMotions)
      if (this.roster.get(id) !== cached.target) this.fixedMotions.delete(id);
    this.index = 0;
    this.servedAhead.clear();
    this.acceptedInPass = 0;
    if (!this.entries.length) {
      this.acceptedOrder = undefined;
      return false;
    }
    this.autoReorder = this.rig.autoReorder?.() ?? false;
    this.orderMetrics = this.rig.orderMetrics ?? DEFAULT_TOUR_ORDER_METRICS;
    const alternate = live && this.autoReorder && !proof && this.orderMetrics[0] === "durationUs" &&
      this.entries.length === 2 && this.entries.every(entry => {
        const target = this.roster.resolve(entry);
        return target?.autoSelected && target.location.kind === "track" && target.program.kind === "strip";
      });
    const reorder = this.autoReorder && !proof?.entries && this.entries.length > 1 && !alternate;
    if (reorder) {
      this.passOrder = planPassOrder({ entries: this.entries, roster: this.roster, predictor: this.predictor,
        rig: this.rig, metrics: this.orderMetrics, initial: this.angles, nowUs, previous: this.predecessor },
        live, this.acceptedOrder);
      this.entries = this.passOrder.entries;
    } else {
      this.passOrder = this.acceptedOrder = undefined;
    }
    if (live && this.autoReorder && !proof && this.entries.length > 1) {
      const lastPass = (id: string) => this.lastServed.get(id)?.pass ?? 0;
      // Preserve the optimized permutation among targets served in the last
      // pass. Move overdue targets forward without repeating a failed turn.
      const ordered = [...this.entries].sort((a, b) =>
        lastPass(a.id) - lastPass(b.id) || (alternate ? Number(a.id === this.lastAcceptedId) -
          Number(b.id === this.lastAcceptedId) : 0));
      if (ordered.some((entry, index) => entry !== this.entries[index])) this.passOrder = undefined;
      this.entries = ordered;
    }
    if (live && this.rig.parallelMonoVisits && this.autoReorder && !proof) {
      const eyes = this.entries.map(entry => this.roster.resolve(entry)?.eyes);
      const barrier = eyes.indexOf("stereo");
      if (barrier > 0 && eyes.lastIndexOf("stereo") === barrier && eyes.includes("L") && eyes.includes("R")) {
        // Anchor the cycle at its only synchronization point so the two
        // mono lanes can run together without crossing the pass boundary.
        this.entries = [...this.entries.slice(barrier), ...this.entries.slice(0, barrier)];
      }
    }
    if (proof) proof.entries = this.entries;
    this.pass++;
    return reorder;
  }

  private motionFor(target: Target, request: MotionRequest, fixed: boolean) {
    if (!this.rig.cacheFixedMotion || !fixed) return compileVisitMotion(request);

    const { A2V, baselineMm, shiftRad, voltageLimit, maxSlewVoltsPerMs, toleranceVolts, maxSamples,
      startUs, waveformUs, endUs, entryUs, exitUs, profile, eyes, markers, ringOffsetUs, triggerDelayUs,
      transferRampUs, handoffAdvanceUs, field, distanceMm, previous, previousAngles, previousVelocity } = request;
    // A frozen target keys the aim and revision. The remaining inputs can
    // vary between visits of that target, even at the same code rate.
    const key = [
      endUs - startUs, waveformUs - startUs, entryUs, exitUs, ringOffsetUs, triggerDelayUs,
      markers?.map(({ tOffsetUs, pulseUs }) => [tOffsetUs, pulseUs]), eyes,
      profile && { ...profile, scan_window: [...profile.scan_window] },
      A2V.L, A2V.R, baselineMm, shiftRad, voltageLimit, maxSlewVoltsPerMs, toleranceVolts, maxSamples,
      transferRampUs, handoffAdvanceUs, distanceMm,
      field && [field.radii.L.slice(), field.radii.R.slice()],
      pairValues(previous), pairValues(previousAngles), pairValues(previousVelocity),
    ];
    const cached = this.fixedMotions.get(target.id);
    const variants = cached?.target === target ? cached.variants : [];
    const known = variants.findIndex(entry => deepEqual(entry.key, key));
    if (known !== -1) {
      const [hit] = variants.splice(known, 1);
      variants.unshift(hit);
      return hit.motion;
    }
    // Compiled paths reference parts of the incoming pose. Make the cached
    // motion immutable without freezing state owned by another visit or the rig.
    const motion = freezeMotion(structuredClone(compileVisitMotion(request)));
    variants.unshift({ key, motion });
    if (variants.length > fixedMotionVariants) variants.pop();
    this.fixedMotions.set(target.id, { target, variants });
    return motion;
  }

  private *plan(nowUs: number, refresh: boolean, inBank = false, lane?: { entry: PassEntry; firstStartUs: number; preparationUs?: number }, allowHandoff = true,
                parallelBudget?: (target: Target, mate: Target) => number | undefined): Generator<number, VisitTurn | null, number> {
    if (!this.entries.length) return null;
    if (!lane) this.preparedIndex = this.index;
    const entry = lane?.entry ?? this.entries[this.index++];
    if (!lane) while (this.index < this.entries.length && this.servedAhead.has(this.entries[this.index])) this.index++;
    const pass = this.pass, visit = ++this.visit;
    const skip = (reason: string): SkippedVisit => ({ kind: "skipped", pass, visit, targetId: entry.id, reason });
    const previous = this.predecessor;
    let handoffUs = previous?.handoff && previous.startUs + previous.handoff.tOffsetUs;
    if (!allowHandoff) handoffUs = undefined;
    let bankFreeUs = previous ? bankReadyUs(this.rig, nowUs, previous.bankReleasedUs) : nowUs;
    let entryUs = this.rig.entryUs;
    let stretchTransfer = !!previous;
    for (let attempt = 0; ; attempt++) {
      const target = this.roster.resolve(entry);
      if (!target) return skip(this.roster.get(entry.id) ? "Disabled during pass" : "Removed during pass");
      let retryWithFreshAim: (() => boolean) | undefined;
      try {
        const mate = parallelBudget && this.parallelMate(target);
        const shared = mate && parallelBudget?.(target, mate);
        const preparationUs = inBank ? 0 : shared ?? lane?.preparationUs ??
          this.rig.uploadPreparationUs?.(target) ?? this.rig.preparationUs;
        const input = {
          ...this.rig, eyes: target.eyes, program: target.program, entryUs,
          bankFreeUs: inBank ? nowUs : Math.max(bankFreeUs, (lane?.firstStartUs ?? 0) - preparationUs),
          preparationUs,
          stationaryObject: target.location.kind === "fixed",
          shortObjectSettleUs: shortObjectSettle(this.rig, target, entryUs, handoffUs === undefined ? undefined : previous?.handoff),
          previousEndUs: previous?.endUs ?? this.rig.runOriginUs,
          previousCloseUs: previous?.closeUs,
          previous: previous?.exposures ?? {}, handoffUs,
          stretchTransfer,
        };
        const { program } = target;
        const responseDelayUs = this.rig.responseDelayUs ?? 0;
        const refreshAim = refresh && (target.location.kind === "track" || this.rig.steering?.(target));
        let schedule = scheduleVisit(input);
        const handoff = schedule.directHandoff ? previous!.handoff! : undefined;
        const position = handoff?.position ?? this.angles;
        if (refreshAim && !lane) {
          nowUs = yield schedule.planAtUs;
          bankFreeUs = Math.max(bankFreeUs, nowUs);
          const changed = this.roster.resolve(entry) !== target || schedule.triggerDelayUs !== (this.rig.triggerDelayUs ?? 0);
          const late = schedule.planAtUs < schedule.startUs && nowUs >= schedule.startUs;
          if (changed || late) {
            if (attempt === 0) continue;
            return skip(changed ? "Target changed during planning" : "Missed upload window");
          }
        }
        retryWithFreshAim = () => {
          if (!refreshAim || !handoff && !schedule.transferStretchUs) return false;
          handoffUs = undefined;
          stretchTransfer = false;
          return true;
        };
        // Bind the newest model once at the upload deadline. Evaluate it at each
        // path time so the transfer, waveform and braking share one immutable model.
        const steering = this.rig.steering?.(target);
        const estimate = steering ? undefined : this.predictor.snapshot(target);
        // A batch can arrive after the controller status used to wake planning.
        // Its calibrated receipt timestamp advances that lower bound on controller time.
        const plannedAtUs = Math.max(nowUs, estimate?.generatedAtUs ?? nowUs);
        if (refreshAim && plannedAtUs >= schedule.startUs && schedule.planAtUs < schedule.startUs) {
          nowUs = bankFreeUs = Math.max(bankFreeUs, plannedAtUs);
          if (attempt === 0) continue;
          return skip("Missed upload window");
        }
        if (!steering && target.location.kind === "track") {
          if (!estimate?.center || estimate.atUs > plannedAtUs) {
            if (retryWithFreshAim()) continue;
            return skip("No current track");
          }
          if (target.autoSelected && !freshTrackAt(target, estimate, plannedAtUs)) {
            if (retryWithFreshAim()) continue;
            return skip("Wide observation expired before planning");
          }
        }
        if (program.kind === "ring") {
          const ringJoinPhaseUs = selectRingJoin(this.rig, target, position,
            t => steering ?? predictedVisitAngle(target, estimate, t + responseDelayUs), schedule, handoff?.velocity);
          if (ringJoinPhaseUs !== undefined) schedule = scheduleVisit({ ...input, ringJoinPhaseUs });
        }
        let firstPredictionUs = Infinity, lastPredictionUs = -Infinity;
        const aimAt = (t: number) => {
          // Timestamp the moving center at the mirror's physical response.
          const aimUs = t + responseDelayUs;
          firstPredictionUs = Math.min(firstPredictionUs, aimUs);
          lastPredictionUs = Math.max(lastPredictionUs, aimUs);
          const point = steering ?? predictedVisitAngle(target, estimate, aimUs);
          if (point && this.rig.field && !inField(this.rig.field, target.eyes, point))
            throw new Error("Predicted aim outside rolling region");
          return point;
        };
        const marker = schedule.markers[0];
        if (program.kind === "strip" && schedule.profile && marker) {
          const midpointUs = schedule.startUs + marker.tOffsetUs + marker.pulseUs / 2;
          const axis = target.location.kind === "fixed" && program.autoAxis && !steering
            ? this.rig.fixedStripAxis?.(target) : predictedStripAxis(target, estimate, midpointUs, plannedAtUs);
          if (axis !== undefined) {
            const profile = { ...schedule.profile, scan_axis_deg: axis };
            const fov = this.rig.field?.foveaFov;
            const stripLength = estimate?.stripLengthRad;
            if (target.autoSelected && !target.amplitudeOverride && fov && stripLength) {
              const left = target.eyes !== "R" ? fov.L : undefined;
              const right = target.eyes !== "L" ? fov.R : undefined;
              const common = left && right ? { x: Math.min(left.x, right.x), y: Math.min(left.y, right.y) }
                : target.eyes === "L" ? left : target.eyes === "R" ? right : undefined;
              if (common) profile.scan_amp = framedStripAmplitude(profile, stripLength, common);
            }
            schedule = { ...schedule, profile };
          }
        }
        const end = aimAt(schedule.endUs - schedule.exitUs);
        if (!end && retryWithFreshAim()) {
          // A later stationary start can use a newer observation at the same code slot.
          continue;
        }
        if (!end) throw new Error("Track expires before the visit finishes");
        let distanceMm = target.distanceMm;
        if (target.autoVergence && this.rig.vergenceDistance) {
          const start = aimAt(schedule.startUs + schedule.entryUs);
          if (!start) return skip("No current track");
          distanceMm = this.rig.vergenceDistance(target, Math.max(Math.abs(start.x), Math.abs(end.x)));
        }
        const motion = this.motionFor(target, {
          ...this.rig.motion, ...schedule, aimAt, distanceMm, field: this.rig.field,
          previous: handoff ?? previous?.endpoint ?? this.rig.initial, previousAngles: position,
          previousVelocity: handoff?.velocity,
        }, target.location.kind === "fixed" && !steering && !target.autoVergence);
        this.pending = { kind: "planned", pass, visit, target, schedule, motion, estimate,
          autoReorder: this.autoReorder, orderMetrics: this.orderMetrics };
        if (estimate) this.pending.forecast = {
          plannedAtUs,
          generatedAtUs: estimate.generatedAtUs,
          observationAgeUs: plannedAtUs - estimate.atUs,
          minHorizonUs: firstPredictionUs - estimate.atUs,
          maxHorizonUs: lastPredictionUs - estimate.atUs,
        };
        if (steering) this.pending.steering = steering;
        if (target.autoVergence) this.pending.vergenceDistanceMm = distanceMm;
        return this.pending;
      } catch (error) {
        if (error instanceof Error && error.message === "Missing valid target prediction" && retryWithFreshAim?.()) continue;
        if (error instanceof EntrySlewError && error.entryUs > entryUs && attempt < 4) {
          // A nonzero arrival velocity changes the peak when the approach stretches.
          const margin = attempt === 0 ? 0 : Math.ceil((error.entryUs - entryUs) / 2);
          entryUs = error.entryUs + margin;
          continue;
        }
        if (handoffUs !== undefined) {
          handoffUs = undefined;
          entryUs = this.rig.entryUs;
          continue;
        }
        return skip(error instanceof Error ? error.message : String(error));
      }
    }
  }
}
