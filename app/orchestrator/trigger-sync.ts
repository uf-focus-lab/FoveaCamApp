// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { pairTriggerBudget, type PairTriggerBudget } from "@lib/camera-config";
import { readTimingLimits } from "@lib/camera-timing";
import {
  createTriggerOpChain,
  engageFailureReason,
  firstErrorLine,
  frameRequestFromBudget,
  isSilent,
  pairExposureReason,
  triggerBlockReason,
  triggerFaultBlocked,
  triggerFaultMessage,
  TriggerFaultDetector,
  TriggerRateWindow,
  TriggerSpanSampler,
  type TriggerTelemetry,
} from "@lib/trigger-sync";
import type { CalibratedTriple } from "./calibration.js";
import { cameraConfigPath } from "./camera.js";
import { followExposure, type ExposureFollower } from "./camera-settings.js";
import {
  armTrigger,
  disarmTrigger,
  FOVEA_READOUT_US,
  hasMeasuredFoveaReadout,
  readTriggerConfig,
} from "./camera-trigger.js";
import { stoppedTitle } from "@lib/motion-status";
import { endsPrograms, plannerStop, type MotionLease } from "./motion-node.js";
import { guarded, report, span, timeSpan } from "./diagnostics.js";
import { hostNowNs } from "./time-align.js";
import { subscribe } from "./store-hub.js";
import { setTimeout as sleep } from "node:timers/promises";

const eyes = ["L", "R"] as const;
/** An edit takes at least this many of the longer period, old or new, after the new pulse is asked for: the frame under way
 *  and the next one may still have the old exposure. */
const SETTLE_PERIODS = 2;
/** An unfit pair is looked at again this often: each look reads both cameras. */
const UNFIT_RETRY_MS = 1000;
const DETACHED = "controller or camera pair detached";

export type PairExposureRequest = ReturnType<typeof frameRequestFromBudget>;

interface TriggerSyncOptions {
  triple(): CalibratedTriple | null;
  controller(): { connected: boolean; enabled: boolean } | null;
  motion(): MotionLease | null;
  /** Starts the session's repeating pair exposure for `request` and returns its
   *  stop. Called again with a new request when a camera's timing changes, once for each edit. */
  expose(request: PairExposureRequest): () => void;
  poseReady(): boolean;
  intent(): boolean;
  now(): number;
  publish(patch: { trigger?: TriggerTelemetry | null; trigger_blocked?: string | null }): void;
}

function pairReason({ leases }: CalibratedTriple): string | null {
  const eye = ({ camera }: CalibratedTriple["leases"]["L"]) =>
    ({ us: camera.exposure, auto: !!camera.exposure_auto_available && camera.exposure_auto !== "Off" });
  try {
    return pairExposureReason(eye(leases.L), eye(leases.R));
  } catch {
    return null; // the budget and the fault gate tell of a camera that does not answer
  }
}

function budgetFor(triple: CalibratedTriple): PairTriggerBudget {
  const read = <T,>(get: () => T, fallback: T): T => {
    try {
      return get();
    } catch {
      return fallback;
    }
  };
  const timing = ({ camera }: CalibratedTriple["leases"]["L"]) => {
    const limits = readTimingLimits(camera);
    const rateCapHz = read(() => camera.frame_rate_enable ? camera.frame_rate : 0, 0);
    const measured = read(() => hasMeasuredFoveaReadout(camera), false);
    return {
      exposureUs: read(() => camera.exposure, 0),
      readoutUs: Math.max(limits.readout_us ?? 0, measured ? FOVEA_READOUT_US : 0),
      maxRateHz: limits.frame_rate_max,
      rateCapHz,
      overlap: read(() => camera.getFeature("TriggerOverlap"), "") === "ReadOut",
    };
  };
  const L = timing(triple.leases.L);
  const R = timing(triple.leases.R);
  return pairTriggerBudget({
    exposureUsL: L.exposureUs,
    exposureUsR: R.exposureUs,
    readoutUsL: L.readoutUs,
    readoutUsR: R.readoutUs,
    overlapL: L.overlap,
    overlapR: R.overlap,
    settleUs: triple.settleTimeUs,
    maxRateHzL: L.maxRateHz,
    maxRateHzR: R.maxRateHz,
    rateCapHzL: L.rateCapHz,
    rateCapHzR: R.rateCapHz,
  });
}

async function restore(triple: CalibratedTriple): Promise<void> {
  for (const eye of eyes)
    await disarmTrigger(triple.leases[eye]).catch(error =>
      report("trigger-sync", `Failed to restore ${eye} camera free-run: ${firstErrorLine(error, 120)}`, "error"));
}

const silent = ({ seenNs, settledNs, budget }: { seenNs: bigint; settledNs: bigint | null; budget: PairTriggerBudget }) =>
  isSilent(seenNs, settledNs ?? 0n, hostNowNs(), budget.minIntervalMs * 1000);

/** Owns one camera pair's trigger mode for the lifetime of an engagement. */
export function createTriggerSync(opts: TriggerSyncOptions) {
  let active = false;
  let generation = 0;
  let faulted = false;
  let unfitUntil = 0;
  let blocked: string | null = null;
  let engaging = false;
  let live: {
    triple: CalibratedTriple;
    controller: { connected: boolean; enabled: boolean };
    motion: MotionLease;
    budget: PairTriggerBudget;
    stopExposures: () => void;
    unsubs: Array<() => void>;
    frames: number;
    rejects: number;
    timeouts: number;
    generation: number;
    /** When the last good exposure was triggered, or the engagement. */
    seenNs: bigint;
    /** Two periods after the last edit; null during one. */
    settledNs: bigint | null;
  } | null = null;
  const rate = new TriggerRateWindow();
  const sampler = new TriggerSpanSampler();
  const fault = new TriggerFaultDetector();
  const reported = new Set<string>();
  const queue = createTriggerOpChain(error => report("trigger-sync", firstErrorLine(error, 120), "error"));

  let changes: Promise<unknown> = Promise.resolve();
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const done = changes.then(run);
    changes = done.catch(() => {});
    return done;
  }

  /** Writes with no exposure asked for, then asks for exposures with the pulse that fits. Resolves
   *  once settled, so that of a drag only the newest value follows. */
  async function retime<T>(write: () => T): Promise<T> {
    const held = live;
    if (!held || held.generation !== generation) return write();
    held.settledNs = null;
    const before = held.budget.minIntervalMs;
    try {
      held.stopExposures();
      return write();
    } finally {
      const reason = pairReason(held.triple);
      if (reason) refuse(reason, true);
      else {
        held.budget = budgetFor(held.triple);
        held.stopExposures = opts.expose(frameRequestFromBudget(held.budget, held.triple.settleTimeUs));
        await sleep(SETTLE_PERIODS * Math.max(before, held.budget.minIntervalMs));
        held.settledNs = hostNowNs();
        if (live === held) fault.reset();
      }
    }
  }
  const follower: ExposureFollower = { name: "Trigger sync", change: (write) => inTurn(() => retime(write)) };

  /** A saved setting may have changed the timing; an edit through the follower has set the pulse already. */
  const refresh = () => void inTurn(async () => {
    if (live && JSON.stringify(budgetFor(live.triple)) !== JSON.stringify(live.budget)) await retime(() => {});
  }).catch(error => report("trigger-sync", firstErrorLine(error, 120), "error"));

  /** Whether an edit was settling at `atNs`: what fails then is our own doing, neither a fault nor news. The new
   *  exposures open only once the mirrors rest, so it settles with the first good one, unless that is long overdue. */
  const settling = (atNs: bigint) => {
    if (!live) return false;
    const { seenNs, settledNs } = live;
    return settledNs === null || atNs < settledNs || (seenNs < settledNs && !silent(live));
  };

  function publishBlocked(reason: string | null): void {
    if (reason === blocked) return;
    blocked = reason;
    opts.publish({ trigger_blocked: reason });
  }

  /** One pulse does not fit the pair: told once, and tried again until the operator has mended it. */
  function refuse(reason: string, engaged = false): void {
    if (reason !== blocked) report("trigger-sync", `Trigger sync is off: ${reason}`, "error");
    unfitUntil = opts.now() + UNFIT_RETRY_MS;
    if (engaged) void stop(reason);
    publishBlocked(reason);
  }

  function publishTelemetry(): void {
    if (!live) return;
    opts.publish({
      trigger: {
        hz: rate.sample(opts.now()),
        pulseMs: live.budget.pulseUs / 1000,
        frames: live.frames,
        rejects: live.rejects,
        timeouts: live.timeouts,
      },
    });
  }

  function stop(reason: string | null = null): Promise<void> {
    generation++;
    // Stop exposures before reconfiguring the cameras. The operation queue
    // holds the original leases until their free-run mode is restored.
    const stopping = live;
    if (stopping) guarded("trigger-sync", stopping.stopExposures);
    return queue(async () => {
      const old = live;
      live = null;
      if (old) {
        old.unsubs.forEach(unsub => guarded("trigger-sync", unsub));
        await timeSpan("trigger-sync.disengage", () => restore(old.triple), { reason });
        opts.publish({ trigger: null });
      }
      publishBlocked(opts.intent() ? reason : null);
    });
  }

  async function engage(): Promise<void> {
    if (live || faulted || !opts.intent()) return;
    if (!active) return publishBlocked("session is not active");
    const triple = opts.triple();
    const controller = opts.controller();
    const motion = opts.motion();
    const reason = triggerBlockReason({ tripleLeased: triple !== null, controller, poseReady: opts.poseReady() });
    if (!triple || !controller || reason) return publishBlocked(reason);
    if (!motion) return publishBlocked("no motion lease");
    const unfit = pairReason(triple);
    if (unfit) return refuse(unfit);
    const attempt = generation;
    let budget: PairTriggerBudget;
    const meta: Record<string, unknown> = { settleUs: triple.settleTimeUs };
    try {
      budget = await timeSpan("trigger-sync.engage", async () => {
        for (const eye of eyes) {
          await armTrigger(triple.leases[eye]);
          meta[eye] = readTriggerConfig(triple.leases[eye]);
        }
        const armedBudget = budgetFor(triple);
        meta.budget = armedBudget;
        return armedBudget;
      }, meta);
    } catch (error) {
      await restore(triple);
      const reason = engageFailureReason(error);
      if (reason !== blocked) report("trigger-sync", reason, "warning");
      publishBlocked(reason);
      return;
    }
    if (attempt !== generation || !active || !opts.intent() ||
        triple !== opts.triple() || controller !== opts.controller() || motion !== opts.motion() ||
        !controller.connected || !controller.enabled || !opts.poseReady() || pairReason(triple)) {
      await restore(triple);
      return;
    }
    rate.reset(opts.now());
    sampler.reset();
    fault.reset();
    reported.clear();
    let exposuresSoFar = 0;
    const failed = (kind: "reject" | "timeout", reason: string, atNs = hostNowNs()) => {
      if (!live) return;
      if (kind === "reject") live.rejects++;
      else live.timeouts++;
      if (settling(atNs)) return;
      if (sampler.shouldLog(kind, reason)) span(`trigger-sync.${kind}`, 0, { reason, exposuresSoFar });
      if (!reported.has(reason)) {
        reported.add(reason);
        report("trigger-sync", reason, "warning");
      }
      const tripped = fault.onFailure(reason, silent(live));
      if (!tripped) return;
      faulted = true;
      report("trigger-sync", triggerFaultMessage(tripped), "error");
      void stop(triggerFaultBlocked(tripped));
    };
    const onExposure = motion.onExposure(record => {
      if (!live || !record.cameras.some(camera => camera === "L" || camera === "R")) return;
      exposuresSoFar++;
      if (record.status === "Ok") {
        live.frames++;
        rate.onExposure();
        fault.onExposure();
        live.seenNs = record.triggerNs ?? hostNowNs();
        if (sampler.shouldLog("exposure")) span("trigger-sync.exposure", 0, {
          frameId: record.frameId,
          exposureMs: record.triggerNs !== null && record.releaseNs !== null
            ? Number(record.releaseNs - record.triggerNs) / 1e6 : null,
          exposuresSoFar,
        });
      } else failed(record.status === "Timeout" ? "timeout" : "reject", `Exposure ${record.status}`, record.triggerNs ?? undefined); // told only after its strobe deadline
    });
    const onFault = motion.onFault(f => {
      if (endsPrograms(f)) {
        // The repeating exposure went with the programs.
        const cause = plannerStop(f);
        if (!faulted) void stop(cause ? stoppedTitle(cause) : DETACHED);
      } else if (f.source === "actuation" || f.kind === "plan" || f.kind === "refused" || f.kind === "triggers")
        failed("reject", f.detail ? `${f.kind}: ${f.detail}` : f.kind);
    });
    live = {
      triple, controller, motion, budget,
      stopExposures: () => {},
      frames: 0, rejects: 0, timeouts: 0,
      generation: attempt, seenNs: hostNowNs(), settledNs: 0n,
      unsubs: [onExposure, onFault, followExposure(eyes.map(eye => triple.leases[eye].camera.serial), follower), ...eyes.map(eye => subscribe(cameraConfigPath(triple.leases[eye].camera), refresh))],
    };
    live.stopExposures = opts.expose(frameRequestFromBudget(budget, triple.settleTimeUs));
    publishBlocked(null);
    publishTelemetry();
  }

  function tick(): void {
    if (live) {
      const controller = opts.controller();
      if (opts.intent() && live.motion === opts.motion() && controller === live.controller && controller.connected &&
          controller.enabled && live.triple === opts.triple() && opts.poseReady())
        publishTelemetry();
      else void stop(DETACHED);
    } else if (opts.intent() && !faulted && !engaging && opts.now() >= unfitUntil) {
      engaging = true;
      void queue(engage).finally(() => { engaging = false; });
    }
  }

  return {
    get engaged() { return live !== null; },
    get minIntervalMs() { return live?.budget.minIntervalMs ?? null; },
    setActive(next: boolean) {
      active = next;
      if (next) {
        faulted = false;
        unfitUntil = 0;
        blocked = null;
      }
    },
    setIntent(on: boolean) {
      if (!on) return stop();
      faulted = false;
      unfitUntil = 0;
      tick();
      return Promise.resolve();
    },
    tick,
    stop,
  };
}
