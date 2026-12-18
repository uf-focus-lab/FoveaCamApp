// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { inField } from "./field";
import { channels } from "@lib/controller-codec";
import {
  MissedVisitDeadline, probeVisits, VisitController, type VisitEvent, type VisitStatus, type VisitTransport, type VisitProgram,
} from "@orchestrator/visit-controller";
import type { VisitJournal } from "./journal";
import { VisitLoop, type PlannedVisit, type SkippedVisit, type VisitRig } from "./loop";
import { freshTrackAt, predictedVisitAngle, type TargetPredictor } from "./prediction";
import type { Target, TargetRoster } from "./targets";
import type { RollingGains } from "./gains";
import type { Eye } from "./rig";
import { programTiming, type PreviousExposure } from "./schedule";
import { ROLLING_LIMITS } from "./defaults";
import { fixedVisitBank, parallelVisitBank } from "./bank";

interface RollingOptions {
  link: VisitTransport;
  rig: VisitRig;
  roster: TargetRoster;
  predictor: TargetPredictor;
  journal: VisitJournal;
  gains?: RollingGains;
  passes: number;
  toleranceUs: number;
  signal?: AbortSignal;
  bankFixedVisits?: boolean;
  /** Rearm the drained camera pair and return the verified timing budget. */
  rearmCameras?(timedUs?: number): Promise<VisitRig["cameras"]>;
  onStarted?(turn: PlannedVisit, atUs: number, banked?: boolean, parallel?: VisitProgram): void;
  onMarker?(event: VisitEvent, turn: PlannedVisit): void;
  onSkipped?(turn: SkippedVisit): void;
  onIdle?(): void;
  /** Live sessions wait for an edit or abort. Finite playback ends on an empty pass. */
  waitForEdit?(): Promise<unknown>;
}

const bankPollAllowanceUs = 1_000;
const uploadBudgetStepUs = 5_000;
const timelyQueuesBeforeBudgetReduction = 20;
const measuredQueuesBeforeBudgetReduction = 4;
const minimumUploadBudgetUs = 6_000;
const movingStripBudgetUs = 16_000;
const timedExposureUs = 10_000;
const eyes = ["L", "R"] as const;

function desiredTimedExposure(roster: TargetRoster) {
  const enabled = roster.list().filter(target => target.enabled);
  if (!enabled.length) return null;
  return enabled.every(({ eyes, program }) => programTiming(program, 0, 0, 0, undefined, eyes)
    .markers.every(marker => marker.pulseUs === timedExposureUs)) ? timedExposureUs : undefined;
}

/** The caller owns the camera lease, controller enablement and recording lifetime. */
export async function runVisitPasses(options: RollingOptions) {
  const { link, roster, predictor, journal, gains, passes, toleranceUs, signal } = options;
  if (!Number.isSafeInteger(passes) || passes < 1 || !(options.rig.preparationUs > 0))
    throw new Error("Rolling playback needs a finite pass count and an upload budget");
  signal?.throwIfAborted();
  let initial = await probeVisits(link);
  if (!initial.closed) throw new Error("Controller already owns a visit run");
  let run = initial.run + 1;
  type UploadBudget = { preparationUs: number; timelyQueues: number; measuredBudgetUs?: number };
  const uploadBudgets = new Map<string, UploadBudget & { target: Target }>();
  const parallelBudgets = new WeakMap<Target, WeakMap<Target, UploadBudget>>();
  function sharedBudget(target: Target, mate: Target) {
    if (rig.steering?.(target) || rig.steering?.(mate)) return;
    const [left, right] = target.eyes === "L" ? [target, mate] : [mate, target];
    let byRight = parallelBudgets.get(left);
    if (!byRight) parallelBudgets.set(left, byRight = new WeakMap());
    let budget = byRight.get(right);
    if (!budget) byRight.set(right, budget = { preparationUs: baseBudgetUs, timelyQueues: 0 });
    return budget;
  }
  let retryBudget: { target: Target; preparationUs: number } | undefined;
  const baseBudgetUs = options.rig.preparationUs;
  let timedUs: number | undefined;
  let timedSupported = !!options.rearmCameras;
  let lastExposures: Partial<Record<Eye, PreviousExposure>> = {};
  const lastStrobeUs: Partial<Record<Eye, number>> = {};
  const rig = { ...options.rig, runOriginUs: initial.nowUs, directHandoff: true,
    bankPollAllowanceUs, strobeToleranceUs: toleranceUs,
    uploadPreparationUs: (target: Target) => {
      if (retryBudget?.target === target) return retryBudget.preparationUs;
      const budget = uploadBudgets.get(target.id);
      const preparationUs = budget?.target === target ? budget.preparationUs : baseBudgetUs;
      // The first fixed path has no predecessor window for its cold fit.
      return !predecessor && rig.cacheFixedMotion && target.location.kind === "fixed"
        ? Math.max(preparationUs, ROLLING_LIMITS.preparationUs) : preparationUs;
    },
    get triggerDelayUs() { return options.rig.triggerDelayUs; },
    get orderMetrics() { return options.rig.orderMetrics; } };
  const startPose = [rig.initial.left, rig.initial.right].flatMap(p => channels(p, link.bias, link.dv));
  if (startPose.some((v, i) => v !== initial.pose[i]))
    throw new Error(`Initial pose differs from held DAC channels [${initial.pose}]`);
  let endpoint = startPose;
  let loop = new VisitLoop(roster, predictor, rig);
  let received = 0, planned = 0, skipped = 0, predecessor = 0, revision = -1;
  let attempted = false;
  let stop: Promise<VisitStatus> | undefined;
  let failure: unknown;
  let lastLogicalVisit = 0;
  let isolatedTurn: { pass: number; targetId: string } | undefined;
  const pending = new Map<number, {
    visits: readonly PlannedVisit[]; owner: readonly PlannedVisit[]; marker: number; faulted?: boolean; markerIndices?: readonly number[]; program?: VisitProgram; started?: number;
  }>();
  let started: VisitEvent | undefined;
  let startNotice = Promise.withResolvers<void>();
  function startParallel(bank: NonNullable<ReturnType<typeof pending.get>>, visit: number, throughUs: number) {
    while ((bank.started ?? 0) < bank.visits.length) {
      const turn = bank.visits[bank.started ?? 0];
      if (turn.schedule.startUs > throughUs) break;
      if (bank.started) journal.event({ kind: "started", run, visit: turn.visit, bank: visit,
        atUs: turn.schedule.startUs, scheduled: true });
      options.onStarted?.(turn, turn.schedule.startUs, true, bank.program);
      bank.started = (bank.started ?? 0) + 1;
    }
  }
  function bind() {
    started = undefined;
    journal.event({ kind: "rolling", run, initial, toleranceUs, bias: link.bias, dv: link.dv,
      runOriginUs: rig.runOriginUs, preparationUs: rig.preparationUs, cameras: rig.cameras,
      cameraMode: rig.cameras.L.timedUs === undefined ? "TriggerWidth" : "Timed", timedUs: rig.cameras.L.timedUs,
      ...(options.bankFixedVisits || rig.parallelMonoVisits ? { banked: true } : {}),
      directHandoff: rig.directHandoff });
    return new VisitController(link, run, event => {
      received++;
      const bank = pending.get(event.visit);
      if (bank && bank.visits.length > 1) journal.event({ kind: "bank-event", run, bank: event.visit, event });
      if (event.kind === "marker" && (options.rearmCameras || gains)) {
        for (const eye of eyes) {
          const fallUs = event.edges[eye]?.fallUs;
          if (fallUs !== undefined) lastStrobeUs[eye] = Math.max(lastStrobeUs[eye] ?? 0, fallUs);
        }
      }
      if (event.kind === "started") {
        started = event;
        startNotice.resolve();
        startNotice = Promise.withResolvers<void>();
        journal.event(event);
        if (bank?.program) startParallel(bank, event.visit, Math.max(event.atUs, bank.program.schedule.startUs));
        else if (bank) options.onStarted?.(bank.visits[0], event.atUs, bank.visits.length > 1);
      } else if (event.kind === "marker") {
        const turn = bank?.owner[event.marker ?? -1];
        if (!bank || !turn || bank.visits.length === 1) {
          journal.event(event);
          if (turn && !event.invalidReason) options.onMarker?.(event, turn);
          return;
        }
        if (bank.program) startParallel(bank, event.visit, event.atUs);
        const index = event.marker!;
        const previous = bank.owner[index - 1];
        if (!bank.markerIndices && !bank.faulted && previous && previous !== turn) {
          journal.event({ kind: "finished", run, visit: previous.visit, bank: event.visit,
            atUs: turn.schedule.startUs, scheduled: true });
          journal.event({ kind: "started", run, visit: turn.visit, bank: event.visit,
            atUs: turn.schedule.startUs, scheduled: true });
          options.onStarted?.(turn, turn.schedule.startUs, true);
        }
        const logical = { ...event, visit: turn.visit, marker: bank.markerIndices?.[index] ?? index - bank.owner.indexOf(turn),
          bank: event.visit, bankMarker: index };
        bank.marker = index;
        journal.event(logical);
        if (!event.invalidReason) options.onMarker?.(logical, turn);
      } else {
        if (event.kind === "fault" && bank) bank.faulted = true;
        else pending.delete(event.visit);
        if (!bank || bank.visits.length === 1) journal.event(event);
        else {
          if (bank.program && event.kind === "finished") startParallel(bank, event.visit, event.atUs);
          const current = bank.owner[Math.max(0, bank.marker)];
          const index = bank.markerIndices ? 0 : bank.visits.indexOf(current);
          for (const turn of bank.visits.slice(index)) {
            journal.event({ ...event, visit: turn.visit, bank: event.visit });
          }
        }
      }
    });
  }
  let device = bind();
  let lastPass = 0;
  function skip(turn: SkippedVisit) {
    if (retryBudget?.target.id === turn.targetId) retryBudget = undefined;
    journal.turn(turn);
    const budget = uploadBudgets.get(turn.targetId);
    if (budget) {
      budget.timelyQueues = 0;
      budget.measuredBudgetUs = undefined;
    }
    skipped++;
    options.onSkipped?.(turn);
  }
  function requestStop() {
    if (!attempted || stop) return;
    stop = device.stop();
    // An abort can arrive while a DATA or QUEUE reply is outstanding.
    void stop.catch(() => {});
  }
  const syncRoster = () => {
    if (revision === roster.revision) return;
    for (const [id, budget] of uploadBudgets) if (roster.get(id) !== budget.target) uploadBudgets.delete(id);
    journal.roster(roster.list());
    revision = roster.revision;
  };
  const check = (state: VisitStatus) => {
    signal?.throwIfAborted();
    // Firmware expires an unaccepted first run at the stage or discard deadline.
    if (attempted && !predecessor && state.closed && state.run === run && !state.accepted && !state.fault) {
      device.dispose();
      initial = state;
      attempted = false;
      revision = -1;
      run++;
      device = bind();
    }
    if (!attempted) {
      if (!state.closed || state.run !== initial.run || startPose.some((v, i) => v !== state.pose[i]))
        throw new Error("Controller ownership or starting pose changed before first upload");
    } else if (state.run !== run || state.closed || state.stopping || state.fault)
      throw new Error(`Unexpected visit state (run ${state.run}, fault ${state.fault})`);
  };
  const nowUs = (state: VisitStatus) => Math.max(state.nowUs, link.estimatedNowUs?.() ?? state.nowUs);
  const canCompileAhead = () => rig.cacheFixedMotion && roster.list().every(target =>
    !target.enabled || (target.location.kind === "fixed" && !rig.steering?.(target) && !target.autoVergence &&
    !(target.program.kind === "strip" && target.program.autoAxis)));
  async function waitUntil(state: VisitStatus, ready: (state: VisitStatus) => boolean, deadlineUs: number,
                           intervalUs = 20_000, waitForBank = false) {
    const expires = performance.now() + Math.max(0, deadlineUs - nowUs(state)) / 1000 + 250;
    for (;;) {
      check(state);
      if (ready(state)) return state;
      // STARTED follows promotion of the queued bank and retirement of its
      // predecessor, including when the splice needs the final strobe to close.
      if (waitForBank && started?.visit === state.queued) {
        return { ...state, active: state.queued, queued: 0, nowUs: Math.max(state.nowUs, started.atUs) };
      }
      if (performance.now() > expires) throw new Error("Controller visit progress timed out");
      const poll = sleep(Math.max(1, Math.min(intervalUs, deadlineUs - nowUs(state)) / 1000), undefined, { signal });
      if (waitForBank) {
        await Promise.race([poll, startNotice.promise]);
        if (started?.visit === state.queued) continue;
      } else await poll;
      state = await device.status();
    }
  }

  let lastStartUs = initial.nowUs, lastEndUs = initial.nowUs;
  function increaseUploadBudget(turn: PlannedVisit, state: VisitStatus, retryOnly: boolean, shared?: UploadBudget) {
    const budget = shared?.preparationUs ?? rig.uploadPreparationUs(turn.target);
    const lateUs = Math.max(0, state.nowUs - turn.schedule.startUs);
    const next = Math.min(Math.max(baseBudgetUs, 250_000),
      Math.ceil((budget + lateUs + uploadBudgetStepUs) / uploadBudgetStepUs) * uploadBudgetStepUs);
    if (next > budget) {
      if (shared) Object.assign(shared, { preparationUs: next, timelyQueues: 0, measuredBudgetUs: undefined });
      else if (retryOnly) retryBudget = { target: turn.target, preparationUs: next };
      else uploadBudgets.set(turn.target.id, { target: turn.target, preparationUs: next, timelyQueues: 0 });
      journal.event({ kind: "upload-budget", run, visit: turn.visit, targetId: turn.target.id, preparationUs: next });
      return true;
    }
    return false;
  }
  function learnUploadBudget(turn: PlannedVisit, state: VisitStatus, elapsedUs: number, shared?: UploadBudget) {
    const { target, schedule, visit } = turn;
    const leadUs = schedule.startUs - state.nowUs;
    const standalone = uploadBudgets.get(target.id);
    let budget = shared ?? (standalone?.target === target ? standalone : undefined);
    if (link.estimatedNowUs?.() !== undefined) {
      if (!budget) {
        const fresh = { target, preparationUs: baseBudgetUs, timelyQueues: 0 };
        uploadBudgets.set(target.id, fresh);
        budget = fresh;
      }
      // A moving strip also pays for the host wake-up and a fresh path fit
      // after planAtUs. Measuring only the serial transfer hides both delays.
      const refit = target.location.kind === "track" && target.program.kind === "strip";
      const costUs = refit ? Math.max(elapsedUs, state.nowUs - schedule.planAtUs) : elapsedUs;
      const neededUs = Math.max(Math.min(refit ? movingStripBudgetUs : minimumUploadBudgetUs, baseBudgetUs),
        Math.ceil((1.15 * costUs + 1_500) / 1000) * 1000);
      if (leadUs >= bankPollAllowanceUs + 2_000 && neededUs < budget.preparationUs) {
        budget.measuredBudgetUs = Math.max(budget.measuredBudgetUs ?? 0, neededUs);
        if (++budget.timelyQueues < measuredQueuesBeforeBudgetReduction) return;
        budget.preparationUs = budget.measuredBudgetUs;
      } else {
        budget.measuredBudgetUs = undefined;
        budget.timelyQueues = 0;
        return;
      }
    } else {
      if (!budget || budget.preparationUs <= baseBudgetUs) return;
      budget.timelyQueues = leadUs >= uploadBudgetStepUs + bankPollAllowanceUs ? budget.timelyQueues + 1 : 0;
      if (budget.timelyQueues < timelyQueuesBeforeBudgetReduction) return;
      budget.preparationUs = Math.max(baseBudgetUs, budget.preparationUs - uploadBudgetStepUs);
    }
    budget.timelyQueues = 0;
    budget.measuredBudgetUs = undefined;
    journal.event({ kind: "upload-budget", run, visit, targetId: target.id, preparationUs: budget.preparationUs });
  }
  async function finishAccepted(state: VisitStatus) {
    if (!predecessor) return state;
    state = await waitUntil(state, s => s.finished === predecessor, lastEndUs);
    if (state.events !== received) throw new Error(`Missing visit events (${received}/${state.events})`);
    return state;
  }
  signal?.addEventListener("abort", requestStop, { once: true });
  try {
    let state = initial;
    let consecutiveMisses = 0, missesAtLimit = 0;
    const rearm = options.rearmCameras;
    let timingRevision = -1;
    let requestedMode: ReturnType<typeof desiredTimedExposure>;
    function requestedTiming() {
      if (!timedSupported) return;
      if (timingRevision !== roster.revision) {
        requestedMode = desiredTimedExposure(roster);
        timingRevision = roster.revision;
      }
      return requestedMode === null ? timedUs : requestedMode;
    }
    let gainRevision = -1;
    let requestedGain: ReturnType<RollingGains["minimum"]>;
    function gainChanged() {
      if (!gains) return false;
      if (gainRevision !== roster.revision) {
        requestedGain = gains.minimum(roster.list());
        gainRevision = roster.revision;
      }
      return gains.needsUpdate(requestedGain);
    }
    async function reconcileCameraSettings() {
      if (requestedTiming() === timedUs && !gainChanged()) return;
      state = await finishAccepted(state);
      const readoutUntilUs = Math.max(0, ...eyes.map(eye => {
        const last = Math.max(lastExposures[eye]?.endUs ?? 0, lastStrobeUs[eye] ?? 0);
        const { readoutUs, guardUs } = rig.cameras[eye];
        return last ? last + Math.ceil(readoutUs + guardUs) : 0;
      }));
      state = await waitUntil(state, s => s.nowUs >= readoutUntilUs, readoutUntilUs);
      if (state.active || state.queued || state.staged || (predecessor && state.accepted !== predecessor))
        throw new Error("Controller still owns an exposure during camera reconfiguration");
      // A roster edit can land while draining or while either eye is being
      // reconfigured. Keep the planner parked until both eyes match the newest roster.
      while (gainChanged() || requestedTiming() !== timedUs) {
        if (gainChanged()) {
          const gain = await gains!.apply(requestedGain);
          signal?.throwIfAborted();
          state = await device.status();
          check(state);
          journal.event({ kind: "camera-gain", run, atUs: state.nowUs, gain });
          syncRoster();
        }
        const requested = requestedTiming();
        if (requested === timedUs) continue;
        let cameras: VisitRig["cameras"];
        let fallbackReason: string | undefined;
        try {
          cameras = await rearm!(requested);
        } catch (error) {
          // A recoverable Timed refusal restores the original TriggerWidth
          // pair. A rollback failure makes camera timing unverified.
          if (requested === undefined || timedUs !== undefined || error instanceof AggregateError) throw error;
          cameras = rig.cameras;
          fallbackReason = error instanceof Error ? error.message : String(error);
        }
        signal?.throwIfAborted();
        const applied = cameras.L.timedUs;
        if (applied !== cameras.R.timedUs || (applied !== undefined &&
            (applied !== requested || !cameras.L.overlap || !cameras.R.overlap)))
          throw new Error("Camera rearm returned inconsistent exposure timing");
        if (requested !== undefined && applied === undefined) timedSupported = false;
        timedUs = applied;
        rig.cameras = cameras;
        state = await device.status();
        check(state);
        journal.event({ kind: "camera-timing", run, atUs: state.nowUs,
          cameraMode: timedUs === undefined ? "TriggerWidth" : "Timed", timedUs, cameras, fallbackReason });
        syncRoster();
      }
    }
    let retriedUpload: { pass: number; targetId: string } | undefined;
    async function recoverDeadline(turn: PlannedVisit, error: MissedVisitDeadline, uploadRevision: number, shared?: UploadBudget) {
      const { pass, visit, target } = turn;
      const alreadyRetried = retriedUpload?.pass === pass && retriedUpload.targetId === target.id;
      // The expired reservation must be reconciled before reusing its bank.
      // Replan with a fresh visit ID and retain the accepted predecessor.
      const canRetry = !alreadyRetried && !state.staged && !state.queued && state.accepted === predecessor &&
          (!state.active || state.active === predecessor) && roster.revision === uploadRevision &&
          roster.get(target.id) === target && turn.schedule.triggerDelayUs === (rig.triggerDelayUs ?? 0);
      const learned = uploadBudgets.get(target.id);
      // A warmed fixed path normally reuses its controller upload. Give this
      // retry time for a full upload after a stall without moving the next
      // pass off its splice. A failed retry still raises the normal budget.
      const retryOnly = !shared && canRetry && rig.cacheFixedMotion === true && target.location.kind === "fixed" &&
        learned?.target === target && learned.preparationUs < baseBudgetUs;
      if (increaseUploadBudget(turn, error.status, retryOnly, shared)) missesAtLimit = 0;
      else if (++missesAtLimit >= 3) throw error;
      if (canRetry) {
        retriedUpload = { pass, targetId: target.id };
        journal.event({ kind: "upload-retry", run, pass, visit, targetId: target.id, atUs: state.nowUs,
          startUs: turn.schedule.startUs, reason: error.message });
        loop.retryPreparation();
      } else {
        skip({ kind: "skipped", pass, visit, targetId: target.id, reason: error.message });
      }
      if (++consecutiveMisses >= 3) {
        await sleep(Math.min(25, consecutiveMisses * 5), undefined, { signal });
        state = await device.status();
        check(state);
      }
    }
    while (loop.nextPass <= passes) {
      signal?.throwIfAborted();
      if (loop.nextPass > lastPass + 1) {
        lastPass = loop.nextPass - 1;
        options.onIdle?.();
        await sleep(25, undefined, { signal });
        state = await device.status();
        check(state);
      }
      syncRoster();
      const compileAhead = canCompileAhead();
      if (predecessor && !compileAhead)
        state = await waitUntil(state, s => !s.queued, lastStartUs, 20_000, true);
      await reconcileCameraSettings();
      syncRoster();
      const waitForPlan = async (planAtUs: number) => {
        const estimatedUs = link.estimatedNowUs?.();
        if (attempted && estimatedUs !== undefined) {
          if (estimatedUs < planAtUs)
            await sleep(Math.max(1, Math.ceil((planAtUs - estimatedUs) / 1000)), undefined, { signal });
          const readyUs = link.estimatedNowUs?.();
          if (readyUs !== undefined && readyUs >= planAtUs) {
            check(state);
            syncRoster();
            return Math.max(state.nowUs, readyUs);
          }
        }
        state = await waitUntil(state, s => s.nowUs >= planAtUs, planAtUs);
        syncRoster();
        return state.nowUs;
      };
      const afterOrder = async () => {
        if (!attempted || link.estimatedNowUs?.() === undefined) state = await device.status();
        check(state);
        syncRoster();
        return nowUs(state);
      };
      let shared: UploadBudget | undefined;
      const pairPreparation = (target: Target, mate: Target) => {
        if (isolatedTurn?.pass === loop.nextPass && isolatedTurn.targetId === target.id) return;
        shared = sharedBudget(target, mate);
        return shared?.preparationUs;
      };
      const prepare = (allowHandoff: boolean, useShared: boolean) => {
        shared = undefined;
        return loop.prepareRolling(nowUs(state), waitForPlan, afterOrder, allowHandoff,
          useShared && rig.parallelMonoVisits ? pairPreparation : undefined);
      };
      let turn = await prepare(true, true);
      const isolated = turn?.kind === "planned" && isolatedTurn?.pass === turn.pass &&
        isolatedTurn.targetId === turn.target.id;
      const combine = (first: PlannedVisit) => parallelVisitBank(loop, first, nowUs(state), initial,
        link.bias, link.dv, toleranceUs, shared?.preparationUs);
      let parallel = !isolated && rig.parallelMonoVisits && turn?.kind === "planned" ? combine(turn) : undefined;
      if (!isolated && rig.parallelMonoVisits && !parallel && turn?.kind === "planned" &&
          turn.schedule.directHandoff && loop.hasParallelCandidate(turn.target)) {
        loop.retryPreparation();
        turn = await prepare(false, true);
        if (turn?.kind === "planned") parallel = combine(turn);
      }
      if (!parallel && shared && turn?.kind === "planned") {
        // A speculative pair can fail its geometry or capacity checks. The
        // standalone upload must use the separately verified standalone budget.
        loop.retryPreparation();
        turn = await prepare(true, false);
      }
      if (turn && (requestedTiming() !== timedUs || gainChanged())) {
        loop.retryPreparation();
        continue;
      }
      if (!turn) {
        if (!options.waitForEdit) break;
        // Let accepted work finish, retaining its endpoint, camera spacing and
        // visit IDs. No clock polling or new run while the roster is empty.
        await finishAccepted(state);
        syncRoster();
        options.onIdle?.();
        while (!roster.list().some(t => t.enabled)) {
          signal?.throwIfAborted();
          await options.waitForEdit();
          signal?.throwIfAborted();
          syncRoster();
        }
        state = await device.status();
        check(state);
        if (endpoint.some((v, i) => v !== state.pose[i]) ||
            (attempted && (state.accepted !== predecessor || state.active || state.queued || state.staged)))
          throw new Error("Controller reservation or held pose changed while idle");
        continue;
      }
      if (turn.kind === "skipped") {
        if (turn.reason === "Track expires before the visit finishes") {
          const budget = uploadBudgets.get(turn.targetId);
          if (budget && budget.preparationUs > baseBudgetUs) {
            const excessUs = budget.preparationUs - baseBudgetUs;
            budget.preparationUs = baseBudgetUs + Math.floor(excessUs / (2 * uploadBudgetStepUs)) * uploadBudgetStepUs;
          }
        }
        skip(turn);
        state = await device.status();
        continue;
      }
      const { schedule, visit, target } = turn;
      const bankTargets = options.bankFixedVisits && canCompileAhead() && roster.get(target.id) === target
        ? roster.list().filter(target => target.enabled).length : 0;
      const fixed = !isolated && !parallel && bankTargets > 1
        ? fixedVisitBank(loop, turn, nowUs(state), passes, bankTargets, initial, link.bias, link.dv) : undefined;
      const batch = parallel || fixed;
      const program = batch?.program ?? turn;
      const visits = batch?.visits ?? [turn];
      const last = fixed ? fixed.last : turn;
      const targetChanged = ({ target, steering }: PlannedVisit) => {
        const aim = rig.steering?.(target);
        return roster.get(target.id) !== target || aim?.x !== steering?.x || aim?.y !== steering?.y;
      };
      const batchChanged = () => batch && ((fixed && !canCompileAhead()) || visits.some(targetChanged));
      // Fixed geometry can be compiled while both banks are reserved. Only
      // the transfer needs to wait, and the target and camera timing must
      // still match when the bank actually opens.
      if (predecessor && state.queued) {
        state = await waitUntil(state, s => !s.queued, lastStartUs, 20_000, true);
        syncRoster();
        const steering = rig.steering?.(target);
        if (batchChanged() || roster.get(target.id) !== target || requestedTiming() !== timedUs || gainChanged() ||
            schedule.triggerDelayUs !== (rig.triggerDelayUs ?? 0) ||
            steering?.x !== turn.steering?.x || steering?.y !== turn.steering?.y ||
            nowUs(state) >= schedule.startUs) {
          loop.retryPreparation();
          continue;
        }
      }
      const uploadRevision = roster.revision;
      check(state);
      if (schedule.endUs - schedule.startUs > initial.maxDurationUs ||
          schedule.markers.length > initial.maxMarkers || turn.motion.samples.length > initial.maxSamples) {
        skip({ kind: "skipped", pass: turn.pass, visit, targetId: target.id,
          reason: "Visit exceeds controller capacity" });
        state = await device.status();
        continue;
      }
      if (attempted && (state.accepted !== predecessor || state.queued))
        throw new Error("Controller reservation changed before upload");
      const uploadStartedAt = performance.now();
      try {
        state = await device.stage(program, predecessor, schedule.startUs, toleranceUs, () => {
          signal?.throwIfAborted();
          attempted = true;
        });
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof MissedVisitDeadline)) throw error;
        state = error.status;
        // A rejected first BEGIN may leave the prior closed run on the controller.
        if (!predecessor && state.run === initial.run) attempted = false;
        check(state);
        if (state.staged || state.queued || (attempted && state.accepted !== predecessor)) throw error;
        await recoverDeadline(turn, error, uploadRevision, shared);
        continue;
      }
      signal?.throwIfAborted();
      if (state.nowUs >= schedule.startUs) {
        const missed = new MissedVisitDeadline(state, "Missed visit upload deadline");
        state = await device.discard(visit);
        check(state);
        await recoverDeadline(turn, missed, uploadRevision, shared);
        continue;
      }
      syncRoster();
      // A different target can change shared settings while this bank is uploading.
      if (batchChanged() || gainChanged() || requestedTiming() !== timedUs) {
        state = await device.discard(visit);
        check(state);
        if (state.staged || state.queued || (attempted && state.accepted !== predecessor))
          throw new Error("Controller reservation changed after discarding for camera settings");
        loop.retryPreparation();
        continue;
      }
      const staleAim = (turn: PlannedVisit) => {
        let invalid = false;
        let moved = false;
        const { schedule, target } = turn;
        if (turn.estimate && turn.forecast) {
          const original = turn.estimate;
          const current = predictor.snapshot(target);
          const firstUs = turn.estimate.atUs + turn.forecast.minHorizonUs;
          const lastUs = turn.estimate.atUs + turn.forecast.maxHorizonUs;
          const valid = (atUs: number) => {
            const aim = predictedVisitAngle(target, current, atUs);
            return aim && (!rig.field || inField(rig.field, target.eyes, aim));
          };
          // A newer frame need not predict backwards into the already-frozen approach.
          const startUs = Math.max(firstUs, current?.atUs ?? firstUs);
          const checkedAtUs = Math.max(state.nowUs, current?.generatedAtUs ?? current?.atUs ?? state.nowUs);
          invalid = !freshTrackAt(target, current, checkedAtUs) || !valid(lastUs) || !valid(startUs) || turn.motion.samples.some(({ tOffsetUs }) => {
            const atUs = schedule.startUs + tOffsetUs + (rig.responseDelayUs ?? 0);
            return atUs > startUs && atUs < lastUs && !valid(atUs);
          });
          const field = rig.field;
          if (!invalid && field && current && (current.sourceUs ?? current.atUs) !== (original.sourceUs ?? original.atUs)) {
            moved = schedule.markers.some(({ tOffsetUs, pulseUs, cameras }) =>
              [0, pulseUs / 2, pulseUs].some(dt => {
                const atUs = Math.max(startUs, Math.min(lastUs, schedule.startUs + tOffsetUs + dt));
                const frozenAim = predictedVisitAngle(target, original, atUs);
                const newestAim = predictedVisitAngle(target, current, atUs);
                if (!frozenAim || !newestAim) return true;
                const dx = (Math.tan(newestAim.x) - Math.tan(frozenAim.x)) * field.focal.x;
                const dy = (Math.tan(newestAim.y) - Math.tan(frozenAim.y)) * field.focal.y;
                // Leave room for tracker jitter while rejecting an appreciable
                // displacement relative to any exposing eye's calibrated view.
                return cameras.some(eye => {
                  const { width, height } = field.footprint[eye];
                  return Math.hypot(dx / width, dy / height) > 0.25;
                });
              }));
          }
        }
        return { invalid, moved };
      };
      const checks = visits.map(logical => ({ ...staleAim(logical), changed: targetChanged(logical) }));
      const [primary, ...partners] = checks;
      const { invalid, moved } = primary;
      const partnerInvalid = partners.some(check => check.invalid || check.moved || check.changed);
      const timingChanged = schedule.triggerDelayUs !== (rig.triggerDelayUs ?? 0);
      if (primary.changed || invalid || moved || partnerInvalid || timingChanged) {
        state = await device.discard(visit);
        if (partnerInvalid && !primary.changed && !invalid && !moved && !timingChanged) {
          check(state);
          if (state.staged || state.queued || state.accepted !== predecessor)
            throw new Error("Controller reservation changed after discarding a stale partner");
          isolatedTurn = { pass: turn.pass, targetId: target.id };
          journal.event({ kind: "upload-retry", run, pass: turn.pass, visit, targetId: target.id,
            atUs: state.nowUs, startUs: schedule.startUs, reason: "Concurrent target changed during upload" });
          loop.retryPreparation();
          continue;
        }
        if (moved && !invalid && !timingChanged && roster.get(target.id) === target &&
            loop.isUnderserved(turn) && retriedUpload?.pass !== turn.pass) {
          check(state);
          if (state.staged || state.queued || state.accepted !== predecessor)
            throw new Error("Controller reservation changed after discarding a stale aim");
          retriedUpload = { pass: turn.pass, targetId: target.id };
          journal.event({ kind: "upload-retry", run, pass: turn.pass, visit, targetId: target.id,
            atUs: state.nowUs, startUs: schedule.startUs, reason: "Target aim moved during upload" });
          loop.retryPreparation();
          continue;
        }
        skip({ kind: "skipped", pass: turn.pass, visit, targetId: target.id,
          reason: timingChanged ? "Exposure offset changed during upload" : moved ? "Target aim moved during upload" : "Target changed or lost during upload" });
        continue;
      }
      if (batch) loop.reserveVisitIds(batch.loop);
      for (const logical of visits) {
        if (gains) logical.gain = gains.forVisit(logical.target);
        journal.turn(logical);
      }
      if (batch || options.onStarted || options.onMarker) {
        if (pending.size >= 2) throw new Error("Missing visit completion acknowledgement");
        pending.set(visit, { visits, owner: batch?.owner ?? schedule.markers.map(() => turn), marker: -1, markerIndices: parallel?.markerIndices, program: parallel?.program });
      }
      try {
        state = await device.queue(visit);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof MissedVisitDeadline) || error.status.accepted !== predecessor ||
            error.status.nowUs < schedule.startUs) throw error;
        pending.delete(visit);
        state = error.status.staged === visit ? await device.discard(visit) : error.status;
        check(state);
        if (state.staged || state.queued || state.accepted !== predecessor) throw error;
        await recoverDeadline(turn, error, uploadRevision, shared);
        continue;
      }
      check(state);
      consecutiveMisses = missesAtLimit = 0;
      const uploadElapsedUs = Math.ceil((performance.now() - uploadStartedAt) * 1000);
      if (shared) learnUploadBudget(turn, state, uploadElapsedUs, shared);
      else if (!parallel) {
        if (retryBudget?.target === target) retryBudget = undefined;
        else learnUploadBudget(turn, state, uploadElapsedUs);
      }
      if (batch) loop = batch.loop;
      else loop.accept(turn);
      const { left, right } = program.motion.samples.at(-1)!;
      endpoint = [left, right].flatMap(p => channels(p, link.bias, link.dv));
      for (const logical of visits) {
        journal.event({ kind: "reserved", run, visit: logical.visit, predecessor: lastLogicalVisit,
          atUs: state.nowUs, queued: state.queued, upload: device.lastUpload,
          ...(batch && { bank: visit }), reservationElapsedUs: uploadElapsedUs,
          queueLeadUs: logical.schedule.startUs - state.nowUs });
        lastLogicalVisit = logical.visit;
      }
      predecessor = visit;
      lastPass = last.pass;
      lastStartUs = schedule.startUs;
      lastEndUs = program.schedule.endUs;
      lastExposures = parallel?.nextPrevious ?? last.schedule.nextPrevious;
      planned += visits.length;
    }
    await finishAccepted(state);
    return { run, planned, skipped, received };
  } catch (error) {
    failure = error;
    const requested = signal?.aborted && error instanceof Error && error.name === "AbortError";
    journal.event({ kind: requested ? "stop-requested" : "interrupted", run, predecessor, reason: String(error) });
    throw error;
  } finally {
    signal?.removeEventListener("abort", requestStop);
    try {
      requestStop();
      if (stop) {
        let state = await stop;
        const expires = performance.now() + initial.maxDurationUs / 1000 + 500;
        while (state.run === run && state.stopping && performance.now() < expires) {
          await sleep(5);
          state = await device.status();
        }
        journal.event({ kind: "released", run, state });
        if (state.run !== run || !state.closed) throw new Error("Could not confirm visit stop");
      }
    } catch (error) {
      journal.event({ kind: "release-error", run, reason: String(error) });
      if (!failure) throw error;
      throw new AggregateError([failure, error], `${failure}. Release failed: ${error}`);
    } finally {
      device.dispose();
    }
  }
}
