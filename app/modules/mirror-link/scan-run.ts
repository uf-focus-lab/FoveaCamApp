// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A scan starts, changes and ends as one ordered list of lease and camera calls. Each eye
// streams its own program against one phase reference; its exposures are queued at fixed
// offsets from the eye's phase anchor. spec: docs/spec/application/mirror-link.md#lifecycle

import type { RecordedInForce } from "../../../docs/schema/fovea.js";
import type { ExposureRecord } from "core/Motion";
import type { Point2d } from "core/Geometry";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { TriggeredTiming } from "@lib/camera-timing";
import { EYES, type Eye } from "@lib/eyes";
import { isHalt, LINK_LOST, MotionStatusError, statusOf, statusView, type MotionStatus, type StatusView } from "@lib/motion-status";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import { errorLine } from "@lib/util/errors";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { report } from "@orchestrator/diagnostics";
import { endsPrograms, motionNode, plannerStop, type LeaseFault } from "@orchestrator/motion-node";
import type { MotionSession } from "@orchestrator/motion-session";
import { same } from "@orchestrator/persist-keys";
import type { ServerSession } from "@orchestrator/runtime";
import { hostNowNs } from "@orchestrator/time-align";
import type { ScanTelemetry, mirrorLink } from "./contract";
import type { Drawing } from "./drawing";
import { createExposureWatch } from "./exposure-watch";
import { firstPassNs, fliesOther, flownOf, isRefused, pathOf, phaseOf, stepBack, revisionInForce, type EyeRun } from "./eye-run";
import type { EyeLane } from "./eye-lane";
import type { Flies, GainRun } from "./gain-run";
import type { IdleRecord } from "./idle-record";
import type { Pose } from "./pose";
import { startRefusal, validateTiming } from "./scan-checks";
import type { ScanLock } from "./scan-lock";
import {
  appliedScan,
  keepWindows,
  refusalFor,
  sameTiming,
  scanProgram,
  type AppliedScan,
  type EyeScanPlan,
} from "./scan-program";
import { eyeReadout, scanReadout } from "./scan-readouts";
import type { ScanSettings } from "./scan-settings";
import type { VergenceRun } from "./vergence-run";
import type { Wiring } from "./wiring";

/** Live replan throttle: at most one replan per this, latest geometry wins. */
const REPLACE_INTERVAL_MS = 33;
/** An edit is over this long after its last change: the scan then takes its own turns and windows. */
const SETTLE_MS = 300;
/** A search for a scan's turns shorter than this is not shown. */
const PREPARING_AFTER_MS = 150;

/** Phase reference lead: the first program must reach the controller before
 *  its phase zero. */
const START_LEAD_NS = 30_000_000n;

export interface ScanRunDeps {
  s: Pick<ServerSession<typeof mirrorLink>, "telemetry" | "stateRevision">;
  pose: Pick<Pose, "eyeCenter" | "aim" | "tracked">;
  idle: Pick<IdleRecord, "left">;
  settings: Pick<ScanSettings, "planFor" | "tell" | "limitRate" | "takeLimits">;
  drawing: Pick<Drawing, "refusals" | "setRefusal" | "drawSoon" | "drawScanGeometry">;
  vergence: Pick<VergenceRun, "flown" | "stay" | "sync" | "stopAutomatic">;
  wiring: Pick<Wiring, "holdCameras" | "releaseCameras" | "syncScanPipes" | "retireScanPipes">;
  gains: Pick<GainRun, "apply" | "applyEye">;
  lane: EyeLane;
  lock: Pick<ScanLock, "edited" | "reset">;
  /** What flies changed, or a running scan ended: for the readers of the pictures. */
  tellReaders(scanning: boolean): void;
  triple(): CalibratedTriple | null;
  motion(): MotionSession | null;
  streamFaults(): StreamFaults;
  /** Focal length of the fovea at neutral aim, in its frame's pixels. */
  focalPx(side: Eye): number | null;
  /** The session's one queue. */
  queue(op: () => Promise<void>): Promise<void>;
}

export function createScanRun(deps: ScanRunDeps) {
  const { s, pose, vergence, lane, lock, gains, tellReaders, triple, motion, focalPx, queue } = deps;
  const { planFor, tell, limitRate, takeLimits } = deps.settings;
  const { refusals, setRefusal, drawSoon, drawScanGeometry } = deps.drawing;
  const { syncScanPipes, retireScanPipes } = deps.wiring;
  const { eyeCenter, aim } = pose;

  // Session-local intent: never persisted, never auto-resumed on re-entry.
  let scanActive = false;
  /** A scan is being started about the pose the loop was on. */
  let centring = false;
  let startsPending = 0;
  /** False from teardown until the next activate. */
  let scanAllowed = false;
  /** `stopScan` commands whose stop op has not run yet. */
  let stopsPending = 0;
  /** Halts so far: what was asked before one does not move the mirrors after it. */
  let halts = 0;
  /** Ends the wait for the planner's turns. */
  let stopWaiting: (() => void) | null = null;

  let scanBlocked: StatusView | null = null;
  function publishScanBlocked(status: MotionStatus | null): void {
    scanBlocked = status && statusView(status);
    s.telemetry({ scan_blocked: scanBlocked });
  }

  /** Local mirror of the published `scan` readout (capture metadata reads it). */
  let activeScan: ScanTelemetry | null = null;

  // -- exposure records -----------------------------------------------------
  const watch = createExposureWatch({ streamFaults: deps.streamFaults });
  /** When the last edit was applied in full. */
  let settledNs = 0n;
  let warnedMismatch = false;

  const motionPerf = () => watch.read(scanActive);

  function publishPerf(): void {
    s.telemetry({ perf: { motion: motionPerf() } });
  }

  function onExposure(record: ExposureRecord): void {
    const side = record.cameras.find((c): c is Eye => c === "L" || c === "R");
    if (!run || !side || record.origin !== "request") return;
    const eye = run.eyes[side];
    if (record.status !== "Cancelled" && record.requestId !== null && eye.requests.includes(record.requestId)) {
      if (eye.replacing) {
        eye.replacing = false;
        endSettling();
      }
      if (record.status === "Ok") eye.lastOkTriggerNs = record.triggerNs ?? 0n;
    }
    if (watch.take(side, record)) publishPerf();
  }

  // -- camera programming (spec §exposure-windows) -------------------------
  /** Arms `side` for `pulseUs`; the armed camera's rate limit is the scan's. */
  async function armEye(side: Eye, t: CalibratedTriple, pulseUs: number): Promise<TriggeredTiming> {
    const timing = await lane.arm(side, t.leases, pulseUs);
    const max = lane.limits(side).frame_rate_max;
    limitRate(side, Number.isFinite(max) ? max : null);
    return timing;
  }

  /** Restores the cameras after `leave`, even when that throws. */
  async function disarmCameras(leave?: () => void): Promise<void> {
    await deps.wiring.releaseCameras(async () => {
      const failures = await lane.disarm();
      if (failures.length)
        report("mirror-link", `camera timing restore incomplete: ${failures.join("; ")}`, "warning");
    }, leave);
  }

  // -- the run -------------------------------------------------------------
  let run: { id: number; eyes: Record<Eye, EyeRun> } | null = null;
  let runIds = 0;
  let revisions = 0;

  const flies = (): Flies => scanActive && run ? { L: run.eyes.L.plan.mode, R: run.eyes.R.plan.mode } : null;

  /** Finds the turns of these eyes' scans off this thread, both at once,
   *  until a stop or `signal`: `lane.play` then answers at once. */
  async function findTurns(
    eyes: { side: Eye; plan: EyeScanPlan; center: Point2d }[],
    { keepTurns = false, signal }: { keepTurns?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (!eyes.length) return;
    const stopped = new Promise<void>(resolve => {
      stopWaiting = resolve;
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    const slow = setTimeout(() => s.telemetry({ scan_preparing: true }), PREPARING_AFTER_MS);
    try {
      await Promise.race([stopped,
        Promise.all(eyes.map(({ side, plan, center }) => motion()!.lease.prepareScan(side, scanProgram(plan, center, keepTurns))))]);
    } finally {
      stopWaiting = null;
      clearTimeout(slow);
      s.telemetry({ scan_preparing: false });
    }
  }

  /** A stream without programs ends the run. A replan refused after its
   *  shape was accepted leaves the lane on the previous scan, so its
   *  exposures and pipes go back to it. */
  function onFault(fault: LeaseFault): void {
    if (endsPrograms(fault)) {
      stopWaiting?.();
      const stop = plannerStop(fault);
      const status: MotionStatus = stop ? { kind: "waiting", fault: stop }
        : { kind: "halted", detail: fault.kind === "closed" ? LINK_LOST : fault.detail };
      void queue(() => abortScanNow(fault.detail, status, () => !!motion()?.halted));
      return;
    }
    if (fault.source !== "planner" || fault.kind !== "plan") return;
    if (pose.tracked) return; // the `vergence` node takes the step back itself
    if (!run) return;
    const side = fault.lane;
    if (side !== "L" && side !== "R") return;
    const eye = run.eyes[side];
    const previous = eye.previous;
    if (!previous) return;
    eye.previous = null;
    const { plan, center, keptTurns } = eye;
    void queue(async () => {
      if (!run || run.eyes[side] !== eye) return;
      const back = stepBack(eye, { plan, center, keptTurns }, previous);
      if (!back.refused) return void Object.assign(eye, back);
      setRefusal(side, refusalFor(fault.detail, plan.profile, previous.plan.profile));
      Object.assign(eye, back, { revision: ++revisions });
      lane.expose(side, eye);
      setInForce(side, null, BigInt(inForce[side]?.atSteadyNs ?? hostNowNs()));
      if (settlesPending === 0) restoreInForce(side);
      setSettling(true);
      syncScanPipes();
      publishReadouts();
      moved();
    });
  }

  async function startScanNow(asked: number, signal?: AbortSignal): Promise<boolean> {
    if (scanActive) return true;
    const t = triple(), m = motion();
    const refusal = startRefusal({
      cameras: () => scanAllowed && !!t && !!m,
      controller: () => !!motionNode().bound?.connected,
      steerable: () => m!.steerable(),
      calibrated: () => m!.calibrated,
    });
    if (refusal?.status) publishScanBlocked(refusal.status);
    if (refusal || !t || !m) return false;
    const plans = { L: planFor("L"), R: planFor("R") };
    const { verge, shift } = vergence.flown();
    tell("verge", verge);
    tell("shift", shift);
    const { stateRevision } = s;
    const cancelled = () => !scanAllowed || triple() !== t || halts !== asked || stopsPending > 0 || !!signal?.aborted;
    // A Stop or a cancel sent during the synchronous register writes is
    // received only once the event loop turns.
    const leaveIfCancelled = async () => {
      await yieldTurn();
      if (cancelled()) throw new MotionStatusError({ kind: "cancelled" });
    };
    watch.reset();
    warnedMismatch = false;
    let streamed = false;
    centring = true;
    vergence.stay();
    try {
      await findTurns(EYES.map(side => ({ side, plan: plans[side], center: eyeCenter(side) })), { signal });
      await leaveIfCancelled();
      const referenceNs = hostNowNs() + START_LEAD_NS;
      const drawn = {} as Record<Eye, { applied: AppliedScan; center: Point2d; anchorNs: bigint }>;
      for (const side of EYES) {
        const plan = plans[side];
        const center = eyeCenter(side);
        const anchorNs = lane.anchorFor(side, plan, referenceNs);
        const played = await lane.play(side, plan, center, { phaseAnchorNs: anchorNs }, null);
        setRefusal(side, played.refusal);
        if (played.refusal) throw new MotionStatusError({ kind: "refused", eye: side, fault: played.refusal.fault, detail: played.refusal.detail });
        streamed = true;
        deps.idle.left([side]);
        drawn[side] = { applied: played.applied, center, anchorNs };
      }
      deps.wiring.holdCameras();
      const timings = {} as Record<Eye, TriggeredTiming>;
      for (const side of EYES) {
        timings[side] = await armEye(side, t, drawn[side].applied.windows[0]!.pulseUs).catch(e => {
          throw new MotionStatusError({ kind: "exposure", eye: side, detail: errorLine(e) });
        });
        await leaveIfCancelled();
      }
      // The armed cameras' readouts space the windows.
      lane.spaceReadouts();
      for (const side of EYES) {
        drawn[side].applied = appliedScan(plans[side], drawn[side].applied.timing, lane.readoutUs(side));
        validateTiming(side, drawn[side].applied, timings[side], lane.limits(side));
      }
      const eyes = {} as Record<Eye, EyeRun>;
      for (const side of EYES) {
        eyes[side] = {
          plan: plans[side], ...drawn[side], referenceNs, keptTurns: false, timing: timings[side], previous: null,
          requests: [], settledAtNs: 0n, replacing: false, lastOkTriggerNs: 0n, refused: null, revision: ++revisions, startedAtNs: referenceNs, stateRevision,
        };
        lane.expose(side, eyes[side]);
      }
      run = { id: ++runIds, eyes };
      scanActive = true;
      pose.tracked = centring = false;
      syncScanPipes();
      for (const side of EYES) {
        await gains.applyEye(side, plans[side].mode);
        await leaveIfCancelled();
      }
      publishScanBlocked(null);
      publishReadouts();
      moved();
      tellReaders(true);
      publishPerf();
      for (const side of EYES) setInForce(side, stateRevision, run.eyes[side].settledAtNs);
      // An edit made while the start was preparing.
      scheduleReplace();
      return true;
    } catch (e) {
      const current = run;
      run = null;
      scanActive = centring = false;
      vergence.sync();
      cancelReplace();
      try {
        if (current) for (const side of EYES) lane.cancel(current.eyes[side]);
        if (streamed) {
          pose.tracked = false; // an eye's scan took its lane from the loop
          aim();
        }
        retireScanPipes();
      } finally {
        await disarmCameras();
        activeScan = null;
        s.telemetry({ scan: null, scan_eyes: { L: null, R: null } });
        await gains.apply(null);
        if (!cancelled()) publishScanBlocked(statusOf(e));
      }
      return false;
    }
  }

  /** Replan the eyes whose program changed, re-expose the eyes whose
   *  windows changed by more than a controller tick; the scan never stops.
   *  While an edit goes on the eyes fly the turns last found, exposed as
   *  before; once it settles they take their own. */
  async function updateScanNow(editing = true): Promise<void> {
    const t = triple(), m = motion();
    if (!scanActive || !run || !t || !m || m.halted) return;
    const current = run, asked = halts, askedRevision = s.stateRevision;
    const next = EYES.map((side) => {
      const plan = planFor(side);
      const center = eyeCenter(side);
      const eye = current.eyes[side];
      const samePath = pathOf(plan, center) === pathOf(eye.plan, eye.center) && (editing || !eye.keptTurns);
      return { side, eye, plan, center, samePath };
    });
    await findTurns(next.filter(n => !n.samePath && !isRefused(n.eye, n.plan, n.center, editing)), { keepTurns: editing });
    if (run !== current || stopsPending > 0 || halts !== asked) return;
    let changed = false;
    for (const { side, eye, plan: searched, center, samePath } of next) {
      const newestRevision = s.stateRevision;
      // The rest of a newer edit flies with the path in hand; its own path
      // is the next replan's.
      const newest = planFor(side);
      const plan = pathOf(newest, eyeCenter(side)) === pathOf(searched, center) ? newest : searched;
      if (isRefused(eye, plan, center, editing)) continue;
      eye.refused = null;
      let { referenceNs, carryPhase } = phaseOf(plan, eye, current.eyes[side === "L" ? "R" : "L"]);
      let anchorNs = lane.anchorFor(side, plan, referenceNs);
      const sameProgram = samePath && !carryPhase && anchorNs === eye.anchorNs;
      let applied = eye.applied;
      if (sameProgram) {
        if (refusals[side]) {
          setRefusal(side, null);
          drawScanGeometry();
        }
        if (same(plan.profile, eye.plan.profile)) continue;
        applied = appliedScan(plan, eye.applied.timing, lane.readoutUs(side));
      } else {
        // The lock may take a refused step back while this plays: the next replan's.
        const offsetNs = lane.anchorFor(side, plan, 0n);
        const played = await lane.play(side, plan, center, { phaseAnchorNs: anchorNs, carryPhase }, eye.plan.profile, editing);
        setRefusal(side, played.refusal);
        if (played.refusal) {
          drawScanGeometry();
          continue;
        }
        applied = played.applied;
        anchorNs = played.anchorNs;
        referenceNs = anchorNs - offsetNs;
        eye.previous = flownOf(eye);
      }
      applied = editing && sameTiming(plan, eye.plan) ? { ...applied, windows: eye.applied.windows } : keepWindows(eye.applied, applied);
      const rewindowed = applied.windows !== eye.applied.windows || anchorNs !== eye.anchorNs;
      let timing = eye.timing;
      const { pulseUs } = applied.windows[0]!;
      if (pulseUs !== eye.applied.windows[0]!.pulseUs) {
        try {
          // A TriggerWidth camera exposes for the pulse: only a Timed one is armed for it.
          if (timing.exposure_mode === "Timed") {
            timing = await armEye(side, t, pulseUs);
            lane.spaceReadouts();
            applied = appliedScan(plan, applied.timing, lane.readoutUs(side));
          }
          validateTiming(side, applied, timing, lane.limits(side));
        } catch (e) {
          return abortScanNow(`${side} scan update failed: ${errorLine(e)}`);
        }
        if (run !== current || halts !== asked) return;
      }
      Object.assign(eye, {
        plan, applied, center, referenceNs, anchorNs, timing, revision: ++revisions,
        stateRevision: plan === newest ? newestRevision : askedRevision,
        keptTurns: sameProgram ? eye.keptTurns : editing && !!plan.fastest,
      });
      if (rewindowed) lane.expose(side, eye);
      changed = true;
    }
    if (!changed) return;
    try {
      syncScanPipes();
    } catch (e) {
      return abortScanNow(`scan pipe rebuild failed: ${errorLine(e)}`);
    }
    await gains.apply(flies());
    publishReadouts();
    drawSoon();
  }

  async function stopScanNow(): Promise<void> {
    const current = run;
    run = null;
    scanActive = false;
    vergence.sync();
    cancelReplace();
    try {
      await disarmCameras(() => {
        for (const side of EYES) if (current) lane.cancel(current.eyes[side]);
        aim();
        retireScanPipes();
      });
    } finally {
      activeScan = null;
      lock.reset();
      splitReadouts = { L: null, R: null };
      s.telemetry({ scan: null, scan_eyes: splitReadouts });
      tellReaders(false);
      try {
        await gains.apply(null);
      } finally {
        publishPerf();
        moved();
      }
    }
  }

  /** `holds`: whether the status is still true once the cameras are restored. */
  async function abortScanNow(reason: string, status: MotionStatus = { kind: "stopped", detail: reason }, holds = () => true): Promise<void> {
    if (!scanActive) return;
    await stopScanNow();
    const shown = holds();
    if (shown) publishScanBlocked(status);
    // A halt is told by its red status alone; a failure also goes to the tray.
    if (!shown || status.kind === "stopped") report("mirror-link", reason, "warning");
  }

  /** Watch for missing exposures. */
  function tickScan(): void {
    if (!scanActive || !run || settlesPending > 0) return;
    watch.check({ L: run.eyes.L.applied.periodUs, R: run.eyes.R.applied.periodUs }, settledNs);
  }

  let splitReadouts: { L: ScanTelemetry | null; R: ScanTelemetry | null } = { L: null, R: null };

  function publishReadouts(): void {
    if (!run) return;
    const { eyes } = run;
    const readout = (side: Eye) => eyeReadout(side, eyes[side], lane.limits(side), focalPx(side));
    const both = { L: readout("L"), R: readout("R") };
    splitReadouts = both;
    activeScan = scanReadout(both);
    s.telemetry({ scan: activeScan, scan_eyes: splitReadouts });
    tellReaders(true);
    if (activeScan.mismatch && !warnedMismatch) {
      warnedMismatch = true;
      report("mirror-link", `the cameras cannot take the exposure windows as asked: ${activeScan.mismatch_reason}`, "warning");
    }
    if (!activeScan.mismatch) warnedMismatch = false;
  }

  /** Something moved or reshaped the pattern: it is drawn, aimed, and flown by a running scan. */
  function moved(): void {
    takeLimits();
    drawSoon();
    if (!triple()) return;
    aim();
    scheduleReplace();
  }

  // Coalesce live geometry changes at 30 Hz; latest wins.
  let replaceTimer: ReturnType<typeof setTimeout> | null = null;
  let replaceQueued = false;
  let lastReplaceAt = -Infinity;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let settling = false;
  /** Settles waiting for their timer or their turn on the chain. */
  let settlesPending = 0;

  function setSettling(value: boolean): void {
    if (settling === value) return;
    settling = value;
    s.telemetry({ scan_settling: value });
  }

  /** Settled once no settle is pending and no replaced exposure can still arrive. */
  function endSettling(): void {
    if (settlesPending === 0 && !EYES.some(side => run?.eyes[side].replacing)) setSettling(false);
  }

  /** Whether an eye flies something other than its profile and center ask for. */
  const eyeEdited = (side: Eye) => {
    if (!run) return false;
    return fliesOther(run.eyes[side], planFor(side), eyeCenter(side));
  };
  const edited = () => EYES.some(eyeEdited);

  /** What each eye flies, as a recording holds it. */
  const inForce: Record<Eye, RecordedInForce | null> = { L: null, R: null };
  let tellInForce: (record: RecordedInForce) => void = () => {};
  function setInForce(eye: Eye, revision: number | null, fromNs: bigint): void {
    if (inForce[eye]?.inForce === revision) return;
    tellInForce(inForce[eye] = { inForce: revision, eye, atSteadyNs: fromNs.toString() });
  }

  /** After an edit: the settings asked for, or those last flown when the planner refused them. */
  function restoreInForce(side: Eye): void {
    if (!run || inForce[side]?.inForce !== null) return;
    const eye = run.eyes[side];
    const revision = revisionInForce({ edited: eyeEdited(side), refused: refusals[side] !== null, flown: eye.stateRevision, asked: s.stateRevision });
    if (revision !== null) setInForce(side, revision, firstPassNs(eye, settledNs));
  }

  function scheduleReplace(): void {
    if (!scanActive) return;
    for (const side of EYES) if (eyeEdited(side)) {
      lock.edited(side);
      setInForce(side, null, hostNowNs());
    }
    // Reverting a refused edit asks for what already flies: the settle clears the refusal.
    if (edited() || EYES.some(side => refusals[side])) setSettling(true);
    if (settleTimer) clearTimeout(settleTimer);
    else settlesPending++;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      void queue(async () => {
        try { await updateScanNow(false); }
        finally {
          settlesPending--;
          settledNs = hostNowNs();
          if (settlesPending === 0) for (const side of EYES) restoreInForce(side);
          endSettling();
        }
      });
    }, SETTLE_MS);
    if (replaceTimer || replaceQueued) return;
    const wait = Math.max(0, lastReplaceAt + REPLACE_INTERVAL_MS - performance.now());
    replaceTimer = setTimeout(() => {
      replaceTimer = null;
      replaceQueued = true;
      lastReplaceAt = performance.now();
      void queue(async () => {
        replaceQueued = false;
        await updateScanNow();
      });
    }, wait);
  }

  function cancelReplace(): void {
    for (const timer of [replaceTimer, settleTimer]) if (timer) clearTimeout(timer);
    if (settleTimer) settlesPending--;
    replaceTimer = settleTimer = null;
    replaceQueued = false;
    for (const side of EYES) {
      if (inForce[side]) setInForce(side, null, hostNowNs());
      inForce[side] = null;
    }
    setSettling(false);
  }

  /** Starts a scan; false when it was refused, cancelled or overtaken by a Stop or a halt. */
  async function start(signal?: AbortSignal): Promise<boolean> {
    if (scanActive) return true;
    const asked = halts;
    startsPending++;
    vergence.sync();
    let ok = false;
    try {
      await queue(async () => {
        if (signal?.aborted || halts !== asked) return;
        vergence.stopAutomatic();
        ok = await startScanNow(asked, signal);
      });
    } finally {
      startsPending--;
      vergence.sync();
    }
    return ok;
  }

  async function stop(): Promise<void> {
    // The request is visible to a start/restart ALREADY in flight (it
    // must not send its START); it clears when this stop op runs, so a
    // start commanded after it proceeds normally.
    stopsPending++;
    stopWaiting?.();
    await queue(async () => {
      stopsPending--;
      await stopScanNow();
    });
    publishScanBlocked(null);
  }

  return {
    /** What each eye flies, null while none does. */
    get run() { return run; },
    /** The pattern each eye flies, null while none does. */
    get flies() { return flies(); },
    get active() { return scanActive; },
    get centring() { return centring; },
    get starting() { return startsPending > 0; },
    get allowed() { return scanAllowed; },
    get blocked() { return scanBlocked; },
    /** The scan pictures an edit still moves. */
    get settling() { return settling; },
    /** An edit waits for its settle. */
    get editing() { return settlesPending > 0; },
    get settledNs() { return settledNs; },
    /** The published readouts. */
    get readouts() { return { scan: activeScan, eyes: splitReadouts }; },
    start, stop, stopNow: stopScanNow, abort: abortScanNow, moved, scheduleReplace,
    onExposure, onFault, motionPerf, tick: tickScan,
    lastRecord: watch.lastRecord,
    open() { scanAllowed = true; },
    /** No start succeeds from here on; one under way leaves. */
    close() {
      scanAllowed = false;
      stopWaiting?.();
    },
    halted() { halts++; },
    showHalt(status: MotionStatus | null): void {
      if (status ? !scanActive : isHalt(scanBlocked)) publishScanBlocked(status);
    },
    /** Tells what each eye flies now, then every change, until the answer is called. */
    followInForce(tell: (record: RecordedInForce) => void): () => void {
      for (const side of EYES) if (inForce[side]) tell(inForce[side]);
      tellInForce = tell;
      return () => { tellInForce = () => {}; };
    },
  };
}

export type ScanRun = ReturnType<typeof createScanRun>;
