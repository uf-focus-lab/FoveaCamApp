// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { pairTriggerBudget, type PairTriggerBudget } from "@lib/camera-config";
import { readTimingLimits } from "@modules/mirror-link/exposure";
import {
  createTriggerOpChain,
  engageFailureReason,
  firstErrorLine,
  frameRequestFromBudget,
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
import {
  disableHardwareTrigger,
  enableHardwareTrigger,
  FOVEA_READOUT_US,
  hasMeasuredFoveaReadout,
  readTriggerConfig,
} from "./camera-trigger.js";
import type { Controller } from "./controller.js";
import { report, span, timeSpan } from "./diagnostics.js";
import { CaptureScheduler } from "./scheduler.js";
import { subscribe } from "./store-hub.js";

const eyes = ["L", "R"] as const;

interface TriggerSyncOptions {
  triple(): CalibratedTriple | null;
  controller(): Controller | null;
  poseReady(): boolean;
  intent(): boolean;
  now(): number;
  publish(patch: { trigger?: TriggerTelemetry | null; trigger_blocked?: string | null }): void;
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
  for (const eye of eyes) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await disableHardwareTrigger(triple.leases[eye]);
        break;
      } catch (error) {
        if (attempt === 1)
          report("trigger-sync", `Failed to restore ${eye} camera free-run: ${firstErrorLine(error, 120)}`, "error");
      }
    }
  }
}

/** Owns one camera pair's trigger mode for the lifetime of an engagement. */
export function createTriggerSync(opts: TriggerSyncOptions) {
  let active = false;
  let generation = 0;
  let faulted = false;
  let blocked: string | null = null;
  let engaging = false;
  let live: {
    triple: CalibratedTriple;
    controller: Controller;
    budget: PairTriggerBudget;
    scheduler: CaptureScheduler;
    unsubs: Array<() => void>;
    frames: number;
    rejects: number;
    timeouts: number;
  } | null = null;
  const rate = new TriggerRateWindow();
  const sampler = new TriggerSpanSampler();
  const fault = new TriggerFaultDetector();
  const reported = new Set<string>();
  const queue = createTriggerOpChain(error => report("trigger-sync", firstErrorLine(error, 120), "error"));

  function publishBlocked(reason: string | null, warn = true): void {
    if (reason === blocked) return;
    blocked = reason;
    opts.publish({ trigger_blocked: reason });
    if (reason && warn) report("trigger-sync", reason, "warning");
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

  function stop(reason: string | null = null, warn = true): Promise<void> {
    generation++;
    // Stop requests before reconfiguring the cameras. The operation queue
    // holds the original leases until their free-run mode is restored.
    const drained = live?.scheduler.stop();
    return queue(async () => {
      const old = live;
      live = null;
      if (old) {
        old.unsubs.forEach(unsub => unsub());
        await drained;
        await timeSpan("trigger-sync.disengage", () => restore(old.triple), { reason });
        opts.publish({ trigger: null });
      }
      publishBlocked(opts.intent() ? reason : null, warn);
    });
  }

  async function engage(): Promise<void> {
    if (live || faulted || !opts.intent()) return;
    if (!active) return publishBlocked("session is not active");
    const triple = opts.triple();
    const controller = opts.controller();
    const reason = triggerBlockReason({ tripleLeased: triple !== null, controller, poseReady: opts.poseReady() });
    if (!triple || !controller || reason) return publishBlocked(reason);
    const attempt = generation;
    let budget: PairTriggerBudget;
    const meta: Record<string, unknown> = { settleUs: triple.settleTimeUs };
    try {
      budget = await timeSpan("trigger-sync.engage", async () => {
        for (const eye of eyes) {
          await enableHardwareTrigger(triple.leases[eye]);
          meta[eye] = readTriggerConfig(triple.leases[eye]);
        }
        const armedBudget = budgetFor(triple);
        meta.budget = armedBudget;
        return armedBudget;
      }, meta);
    } catch (error) {
      await restore(triple);
      publishBlocked(engageFailureReason(error));
      return;
    }
    if (attempt !== generation || !active || !opts.intent() ||
        triple !== opts.triple() || controller !== opts.controller() ||
        !controller.connected || !controller.enabled || !opts.poseReady()) {
      await restore(triple);
      return;
    }
    rate.reset(opts.now());
    sampler.reset();
    fault.reset();
    reported.clear();
    let acksSoFar = 0;
    const failed = (kind: "rej" | "timeout", error: unknown) => {
      if (!live) return;
      if (kind === "rej") live.rejects++;
      else live.timeouts++;
      const reason = firstErrorLine(error, 120);
      if (sampler.shouldLog(kind, reason)) span(`trigger-sync.${kind}`, 0, { reason, acksSoFar });
      if (!reported.has(reason)) {
        reported.add(reason);
        report("trigger-sync", reason, "warning");
      }
      const code = (error as { code?: unknown } | null)?.code;
      const tripped = fault.onFailure(reason, typeof code === "number" ? String(code) : reason);
      if (!tripped) return;
      faulted = true;
      report("trigger-sync", triggerFaultMessage(tripped), "error");
      void stop(triggerFaultBlocked(tripped), false);
    };
    const scheduler = new CaptureScheduler({
      completionTimeoutMs: () => Math.max(1000, (live?.budget.minIntervalMs ?? 0) * 3),
      capture: request => {
        if (!controller.connected || !controller.enabled) throw new Error("Mirror output is disabled");
        return controller.capture(request);
      },
      onAccepted: () => { acksSoFar++; },
      onFrame: frame => {
        if (!live) return;
        live.frames++;
        rate.onFin();
        fault.onFin();
        if (sampler.shouldLog("fin")) span("trigger-sync.fin", 0, {
          frameId: frame.frameId,
          exposureMs: Number(frame.tExposure - frame.tTrigger) / 1e6,
          acksSoFar,
        });
      },
      onReject: ({ error }) => failed("rej", error),
      onTimeout: ({ error }) => failed("timeout", error),
    });
    const refresh = () => {
      if (live?.scheduler !== scheduler) return;
      live.budget = budgetFor(triple);
      scheduler.setTarget(frameRequestFromBudget(live.budget, triple.settleTimeUs));
    };
    live = {
      triple, controller, scheduler, budget,
      frames: 0, rejects: 0, timeouts: 0,
      unsubs: eyes.map(eye => subscribe(cameraConfigPath(triple.leases[eye].camera), refresh)),
    };
    scheduler.setTarget(frameRequestFromBudget(budget, triple.settleTimeUs));
    scheduler.start();
    publishBlocked(null);
    publishTelemetry();
  }

  function tick(): void {
    if (live) {
      if (opts.intent() && live.controller === opts.controller() && live.controller.connected &&
          live.controller.enabled && live.triple === opts.triple() && opts.poseReady())
        publishTelemetry();
      else void stop("controller or camera pair detached");
    } else if (opts.intent() && !faulted && !engaging) {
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
        blocked = null;
      }
    },
    setIntent(on: boolean) {
      if (!on) return stop();
      faulted = false;
      tick();
      return Promise.resolve();
    },
    tick,
    stop,
  };
}
