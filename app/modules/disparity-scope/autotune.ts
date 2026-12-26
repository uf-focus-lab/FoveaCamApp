// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Vergence auto-tune run — the state machine the session feeds with match-pair
// samples: CMA-ES searches the shares of pan and depth per step, scored on
// scripted target steps. PURE over injected hooks: the session owns pose and
// gain application; every terminal path is a callback, never a throw.
// Behavior spec: docs/spec/application/disparity-scope.md#autotune.

import { DEFAULT_VERGENCE_TUNING, MOST_SHARE, type Gains } from "@lib/vergence/tuning";
import { CmaEs } from "./cma-es";
import {
  regulationCost,
  stepCost,
  MIN_TRACE_SAMPLES,
  UNMEASURABLE_COST,
  type StepTraceSample,
} from "./step-cost";

export type DofName = "panX" | "panY" | "verge" | "v_shift";
export const DOF_ORDER: readonly DofName[] = ["panX", "panY", "verge", "v_shift"];
export type DofErrors = Record<DofName, number>;

export type GainSet = Gains;

export type AutotunePhase = "eval" | "done" | "failed" | "aborted";

export type AutotuneProgress = {
  phase: AutotunePhase;
  /** Candidates scored / total budget (incl. baseline). */
  evals: number;
  budget: number;
  bestCost: number | null;
  /** Cost of the PRE-TUNE gains under the same protocol (comparison anchor). */
  baselineCost: number | null;
  message: string | null;
  /** Final gains on `done`. */
  gains: GainSet | null;
};

export type FeedSample = {
  /** ms (strictly increasing). */
  t: number;
  /** Per-DOF `setpoint − measurement` errors from the current match pair. */
  errors: DofErrors;
  /** Both match scores cleared `min_score` — untrusted samples are skipped. */
  scoreOk: boolean;
};

export interface AutotuneHooks {
  /** The loop's commanded pose. */
  pose(): DofErrors;
  /** Apply a candidate gain set to the LIVE controllers (not persisted). */
  applyGains(g: GainSet): void;
  /** Scripted step: offset the target by `px` along +x from the tune base. */
  setTargetOffset(px: number): void;
  progress(p: AutotuneProgress): void;
  finished(o: {
    phase: "done" | "failed" | "aborted";
    gains: GainSet | null;
    message: string | null;
  }): void;
}

export interface AutotuneOptions {
  /** Pre-tune gains: the first candidate, so the result is never worse on the rig's own score. */
  initialGains: GainSet;
  /** Settle window before each scripted step (ms). */
  evalSettle?: number;
  /** Recorded window after each scripted step (ms). */
  evalWindow?: number;
  /** CMA-ES candidate budget (the baseline rides on top). */
  evalBudget?: number;
  /** Scripted target step (px along +x). */
  stepPx?: number;
  seed?: number;
  /** Time at run start (feeds the starvation watchdog). */
  startT?: number;
  /** No trusted sample for this long (ms) → the run fails closed. */
  starveTimeout?: number;
}

const OPT_DEFAULTS = {
  evalSettle: 900,
  evalWindow: 2400,
  evalBudget: 24,
  stepPx: 40,
  seed: 1,
  startT: 0,
  starveTimeout: 6000,
} as const;

/** A candidate's score is the mean over so many jumps. */
const JUMPS = 4;

/** Cross-coupling weight on the non-stepped DOFs' regulation cost. */
const EVAL_REG_WEIGHT = 1;

/** What is searched: a sideways jump does not exercise the vertical share. */
export function gainsToVector(g: GainSet): number[] {
  return [g.pan, g.depth];
}

export function vectorToGains(v: readonly number[], { v_shift }: GainSet): GainSet {
  return { pan: v[0]!, depth: v[1]!, v_shift };
}

type EvalCandidate = {
  /** Null: the pre-tune gains. */
  x: readonly number[] | null;
  gains: GainSet;
  jumps: number;
  cost: number;
  /** Samples to wait before a jump: each comes at another one of the loop's cycle. */
  wait: number;
  settleUntil: number;
  jumped: boolean;
  jumpT: number;
  recordUntil: number;
  trace: Record<DofName, StepTraceSample[]>;
};

const noTrace = (): EvalCandidate["trace"] => ({ panX: [], panY: [], verge: [], v_shift: [] });

export class AutotuneRun {
  private readonly o: Required<AutotuneOptions>;
  private readonly p: AutotuneProgress;
  private terminal = false;
  private lastFeedT: number;
  private lastGoodT: number;

  private readonly cma: CmaEs;
  private started = false;
  private current: EvalCandidate | null = null;
  private offset = 0;
  private bestGains: GainSet;

  constructor(
    private readonly hooks: AutotuneHooks,
    opts: AutotuneOptions,
  ) {
    this.o = { ...OPT_DEFAULTS, ...opts };
    this.lastFeedT = this.o.startT;
    this.lastGoodT = this.o.startT;
    this.bestGains = this.o.initialGains;
    const x0 = gainsToVector(DEFAULT_VERGENCE_TUNING);
    this.cma = new CmaEs({
      x0,
      sigma0: MOST_SHARE / 4,
      lo: x0.map(() => 0),
      hi: x0.map(() => MOST_SHARE),
      seed: this.o.seed,
      maxEvals: this.o.evalBudget,
    });
    this.p = {
      phase: "eval",
      evals: 0,
      budget: this.o.evalBudget + 1,
      bestCost: null,
      baselineCost: null,
      message: null,
      gains: null,
    };
    hooks.progress({ ...this.p });
  }

  get done(): boolean {
    return this.terminal;
  }

  /** True when no sample arrived for `starveTimeout` — the session's watchdog
   *  polls this out-of-loop (a dead match feed would otherwise wedge the run). */
  starved(t: number): boolean {
    return !this.terminal && t - this.lastFeedT > this.o.starveTimeout;
  }

  abort(reason: string): void {
    if (this.terminal) return;
    this.finish("aborted", null, reason);
  }

  /** Fail the run closed (the session's starvation watchdog): a dead match
   *  feed is a FAILURE — "aborted" means user action everywhere else. */
  fail(message: string): void {
    if (this.terminal) return;
    this.finish("failed", null, message);
  }

  /** Whether the law may step until the next sample. */
  feed(s: FeedSample): boolean {
    if (this.terminal) return false;
    this.lastFeedT = s.t;
    if (s.scoreOk) this.lastGoodT = s.t;
    else if (s.t - this.lastGoodT > this.o.starveTimeout) {
      this.finish("failed", null, "no trusted matches (score below min)");
      return false;
    }
    return this.feedEval(s);
  }

  private publish(patch: Partial<AutotuneProgress>): void {
    Object.assign(this.p, patch);
    this.hooks.progress({ ...this.p });
  }

  private finish(
    phase: "done" | "failed" | "aborted",
    gains: GainSet | null,
    message: string | null,
  ): void {
    this.terminal = true;
    this.publish({ phase, gains, message });
    this.hooks.finished({ phase, gains, message });
  }

  private startNextCandidate(t: number): boolean {
    let x: readonly number[] | null = null;
    if (this.started) {
      x = this.cma.ask()[0] ?? null;
      if (!x) {
        this.finishEval();
        return false;
      }
    }
    this.started = true;
    const gains = x ? vectorToGains(x, this.o.initialGains) : this.o.initialGains;
    this.hooks.applyGains(gains);
    this.current = {
      x,
      gains,
      jumps: 0,
      cost: 0,
      wait: 0,
      settleUntil: t + this.o.evalSettle,
      jumped: false,
      jumpT: 0,
      recordUntil: 0,
      trace: noTrace(),
    };
    return true;
  }

  private jumpCost(c: EvalCandidate): number {
    if (c.trace.panX.length < MIN_TRACE_SAMPLES) return UNMEASURABLE_COST;
    const base = stepCost(c.trace.panX);
    let peak = 0;
    for (const s of c.trace.panX) peak = Math.max(peak, Math.abs(s.error));
    let reg = 0;
    for (const dof of DOF_ORDER)
      if (dof !== "panX") reg += regulationCost(c.trace[dof], peak);
    return base + EVAL_REG_WEIGHT * reg;
  }

  private feedEval(s: FeedSample): boolean {
    if (!this.current && !this.startNextCandidate(s.t)) return false;
    const c = this.current!;
    if (s.t < c.settleUntil || c.wait-- > 0) return true;
    if (!c.jumped) {
      c.jumped = true;
      this.offset = this.offset === 0 ? this.o.stepPx : 0;
      this.hooks.setTargetOffset(this.offset);
      c.jumpT = s.t;
      c.recordUntil = s.t + this.o.evalWindow;
      return true;
    }
    if (s.t < c.recordUntil) {
      const pose = this.hooks.pose();
      if (s.scoreOk)
        for (const dof of DOF_ORDER)
          c.trace[dof].push({
            t: s.t - c.jumpT,
            error: s.errors[dof],
            command: pose[dof],
          });
      return true;
    }
    c.cost += this.jumpCost(c) / JUMPS;
    if (++c.jumps < JUMPS) {
      Object.assign(c, { jumped: false, wait: c.jumps, settleUntil: s.t + this.o.evalSettle, trace: noTrace() });
      return true;
    }
    const cost = c.cost;
    this.current = null;
    if (c.x) this.cma.tell(c.x, cost);
    else this.publish({ baselineCost: cost });
    this.publish({ evals: this.p.evals + 1 });
    if (cost < (this.p.bestCost ?? Infinity)) {
      this.bestGains = c.gains;
      this.publish({ bestCost: cost });
    }
    if (!this.cma.done) return true;
    this.finishEval();
    return false;
  }

  private finishEval(): void {
    this.hooks.applyGains(this.bestGains);
    this.hooks.setTargetOffset(0);
    this.offset = 0;
    this.finish("done", this.bestGains, null);
  }
}
