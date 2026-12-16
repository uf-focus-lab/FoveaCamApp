// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { Worker } from "node:worker_threads";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { MirrorDynamicsDecision } from "@lib/mirror-dynamics";
import type { RollingTelemetry } from "../../contract";
import type { PlannedVisit, VisitRig } from "../loop";
import { cycleFromVisits, type Cycle, type ShadowInput } from "./periodic";
import type { compareMotion } from "./comparison";

type Simulation = ReturnType<typeof compareMotion>;

type Qualified = Extract<MirrorDynamicsDecision, { mode: "qualified" }>;
export type Comparison = {
  pass: number;
  periodUs: number;
  targets: Cycle["targets"];
  windows: Cycle["windows"];
  result?: Simulation;
  triggerDelayUs: number;
  reason: string;
  verifiedForDrive: false;
};

export function dynamicsStatus(decision: MirrorDynamicsDecision, comparison?: Comparison): RollingTelemetry["dynamics"] {
  if (decision.mode !== "qualified") return decision;
  const details = [comparison?.reason ?? "Awaiting a repeatable fixed tour"];
  const result = comparison?.result;
  if (result) {
    for (const eye of ["L", "R"] as const) {
      const { baseline, candidate } = result.nominal[eye];
      if (baseline && candidate)
        details.push(eye + " RMS " + (baseline.rmsRad * 1000).toFixed(3) + " → " + (candidate.rmsRad * 1000).toFixed(3) + " mrad");
    }
    const peak = Math.max(result.metrics.L.shiftedPeakRad, result.metrics.R.shiftedPeakRad);
    details.push((peak * 180 / Math.PI).toFixed(4) + "° shifted peak");
  }
  return { lpf: decision.lpf, mode: "shadow", revision: decision.revision, reason: details.join(" · ") };
}

export function runShadow(input: ShadowInput, signal: AbortSignal): Promise<Simulation> {
  return new Promise((resolve, reject) => {
    const path = join(dirname(fileURLToPath(import.meta.url)), "mirror-dynamics-worker.js");
    const worker = new Worker(path, { workerData: input });
    const stop = () => { void worker.terminate(); };
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => {
      signal.removeEventListener("abort", stop);
      reject(new Error("Mirror simulation exited before returning a result (" + code + ")"));
    });
  });
}

export class ShadowMonitor {
  private visits: PlannedVisit[] = [];
  private previous?: Cycle;
  private job?: AbortController;
  private skipped?: number;

  constructor(private decision: Qualified, private motion: VisitRig["motion"],
    private maps: () => ShadowInput["maps"], private publish: (comparison?: Comparison) => void,
    private solve = runShadow) {}

  reset(skipPass?: number, notify = true) {
    this.skipped = skipPass;
    this.visits = [];
    this.previous = undefined;
    if (this.job) {
      this.job.abort();
      this.job = undefined;
      if (notify) this.publish();
    }
  }

  start(turn: PlannedVisit) {
    const first = this.visits[0];
    if (turn.target.location.kind !== "fixed" || turn.steering || turn.target.autoVergence ||
        (first && turn.schedule.triggerDelayUs !== first.schedule.triggerDelayUs) ||
        !turn.schedule.directHandoff) {
      this.reset(turn.pass);
      return;
    }
    if (turn.pass === this.skipped) return;
    if (first && first.pass !== turn.pass) {
      const cycle = cycleFromVisits(this.visits, turn);
      this.visits = [];
      if (!cycle || !isDeepStrictEqual(this.previous, cycle)) {
        this.reset();
        this.previous = cycle;
      } else if (!this.job) {
        this.job = new AbortController();
        void this.compare(first.pass, cycle, this.job.signal);
      }
    }
    this.visits.push(turn);
  }

  private async compare(pass: number, cycle: Cycle, signal: AbortSignal) {
    const { eyes, limits, expiresAtMs } = this.decision;
    if (Date.now() >= expiresAtMs) return;
    const { periodUs, targets, windows, samples, triggerDelayUs } = cycle;
    let comparison: Comparison;
    try {
      const result = await this.solve({
        periodUs, windows, samples, triggerDelayUs, maps: this.maps(), models: eyes,
        maxSlewVoltsPerMs: Math.min(limits.maxSlewVoltsPerMs, this.motion.maxSlewVoltsPerMs),
        voltageLimit: Math.min(limits.voltageLimit, this.motion.voltageLimit),
        timingUncertaintyUs: limits.maxTimingErrorUs,
      }, signal);
      const peak = Math.max(result.metrics.L.shiftedPeakRad, result.metrics.R.shiftedPeakRad);
      const reason = peak > limits.maxErrorRad ? "Predicted pointing error exceeds profile" : "Steady state only · Tilt, settling and stops unverified";
      comparison = { pass, periodUs, targets, windows, triggerDelayUs, reason, result, verifiedForDrive: false };
    } catch (error) {
      comparison = { pass, periodUs, targets, windows, triggerDelayUs, reason: String(error), verifiedForDrive: false };
    }
    if (!signal.aborted && Date.now() < expiresAtMs) this.publish(comparison);
  }
}
