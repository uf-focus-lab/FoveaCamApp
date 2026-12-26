// Auto-tune — run machine + optimizer SMOKE TEST against a toy
// delayed plant under the native law. This asserts that the search ends on shares within the
// limit that cost the SIM no more than DEFAULT_TUNING — it is
// NOT a claim about the rig (spec docs/spec/application/disparity-scope.md#autotune).

import { describe, expect, it } from "vitest";
import { inverseTriangulate, vergeToDistance } from "@lib/stereo";
import { Testing } from "core";
import type { Point2d } from "core/Geometry";
import {
  AutotuneRun,
  DOF_ORDER,
  gainsToVector,
  vectorToGains,
  type AutotuneHooks,
  type AutotuneOptions,
  type AutotuneProgress,
  type DofErrors,
  type GainSet,
} from "@modules/disparity-scope/autotune";
import {
  regulationCost,
  stepCost,
  type StepTraceSample,
} from "@modules/disparity-scope/step-cost";
import { MOST_SHARE } from "@lib/vergence/tuning";
import { DEFAULT_TUNING } from "@modules/disparity-scope/contract";

// Physical envelope mirroring the session's (rad; contract limit constants).
const SHIFT_LIM = 0.0873;
const VSHIFT_LIM = 0.0349;
const BASELINE = 200;
const VERGE_MAX = Math.sqrt(BASELINE / 150);
/** Scene plane depth; verge equilibrium = √(BASELINE/Zs) ≈ 0.6. */
const SCENE_Z = 555.6;
const VERGE0 = Math.sqrt(BASELINE / SCENE_Z);

const DEFAULT_GAINS: GainSet = {
  pan: DEFAULT_TUNING.pan,
  depth: DEFAULT_TUNING.depth,
  v_shift: DEFAULT_TUNING.v_shift,
};

type Pose = { l: Point2d; r: Point2d };
type Dofs = Record<keyof DofErrors, number>;

const LENS = { focal: { x: 1000, y: 1000 }, center: { x: 0, y: 0 } };
const px = (angle: Point2d): Point2d => ({ x: Math.tan(angle.x) * LENS.focal.x, y: Math.tan(angle.y) * LENS.focal.y });

/** One tick is a frame. */
const FRAME_MS = 33;

/** The native law. */
class Law {
  value: Dofs = { panX: 0, panY: 0, verge: 0, v_shift: 0 };
  gains = DEFAULT_GAINS;
  hold = false;
  private readonly native = Testing.vergenceLaw();

  set(now: number, dof: Partial<Dofs>): void {
    this.value = this.native({ now: now * FRAME_MS, params: this.params(), dof }).dof;
  }
  /** Steps on the pair exposed `delay` ticks ago unless held; its errors either way. */
  step(now: number, delay: number, seen: Pose, target: Point2d): DofErrors | null {
    const { dof, error } = this.native({
      now: now * FRAME_MS, params: this.params(), target: px(target), pair: { L: px(seen.l), R: px(seen.r), score: 1, seq: now, at: (now - delay) * FRAME_MS },
    });
    this.value = dof;
    return error ?? null; // none before the mirrors stood once
  }
  private params() {
    const { pan, depth, v_shift } = this.gains;
    return {
      lens: LENS, baselineMm: BASELINE, share: { pan, verge: depth, v_shift },
      limits: { pan: SHIFT_LIM, verge: VERGE_MAX, v_shift: VSHIFT_LIM },
      minScore: 0, hold: this.hold,
    };
  }
}

/** Miscalibrated actuation map (an A2V regression error): the reconstruction's
 *  target feedthrough lands short, leaving the residual only FEEDBACK removes —
 *  without it a scripted target step exercises the plant, not the gains. */
const GAIN_ERR = 0.85;

/**
 * Toy plant: mirror pose follows the command with a first-order lag through a
 * miscalibrated gain, the MATCHED CENTERS are the gaze rays' intersections
 * with a frontal scene plane at `SCENE_Z` re-projected into the wide camera
 * (eyes at x = ∓baseline/2 — the same geometry `inverseTriangulate`
 * commands), and the measurement rides a transport delay line — the
 * capture→match pipeline lag the proposal names.
 */
class Sim {
  t = 0;
  readonly base: Point2d = { x: 0.1, y: 0.05 };
  target: Point2d = { ...this.base };
  readonly law = new Law();
  lastErrors: DofErrors | null = null;
  /** Test hook: distort what the matches show (e.g. sever one DOF's channel). */
  mangle: (seen: Pose) => Pose = (seen) => seen;
  private cmd: Pose;
  private pose: Pose;
  private line: Pose[] = [];

  constructor(gains: GainSet, readonly tau = 1, readonly delay = 2) {
    this.law.gains = gains;
    this.law.set(0, { verge: VERGE0 }); // converged on the scene plane
    const v = this.follow();
    this.cmd = v;
    this.pose = { l: { ...v.l }, r: { ...v.r } };
    for (let i = 0; i < this.delay; i++) this.line.push(this.snapshot());
  }

  private follow(): Pose {
    const { panX, panY, verge, v_shift } = this.law.value;
    return inverseTriangulate({ x: this.target.x + panX, y: this.target.y + panY }, BASELINE, vergeToDistance(verge, BASELINE), v_shift);
  }

  private snapshot(): Pose {
    return { l: { ...this.pose.l }, r: { ...this.pose.r } };
  }

  /** Gaze angles → matched centers on the wide frame via the scene plane. */
  private project(p: Pose): Pose {
    const b = BASELINE / 2;
    return {
      l: { x: Math.atan((-b + SCENE_Z * Math.tan(p.l.x)) / SCENE_Z), y: p.l.y },
      r: { x: Math.atan((b + SCENE_Z * Math.tan(p.r.x)) / SCENE_Z), y: p.r.y },
    };
  }

  /** One camera/match tick — mirrors the session's autotune control tick. */
  tick(run: AutotuneRun | null): void {
    this.t++;
    for (const eye of ["l", "r"] as const) {
      this.pose[eye].x += (GAIN_ERR * this.cmd[eye].x - this.pose[eye].x) / this.tau;
      this.pose[eye].y += (GAIN_ERR * this.cmd[eye].y - this.pose[eye].y) / this.tau;
    }
    this.line.push(this.snapshot());
    const seen = this.mangle(this.project(this.line.shift()!));
    this.lastErrors = this.law.step(this.t, this.delay, seen, this.target);
    this.law.hold = !!run && !run.done && (!this.lastErrors || !run.feed({ t: this.t, errors: this.lastErrors, scoreOk: true }));
    this.cmd = this.follow();
  }
}

type Outcome = { phase: string; gains: GainSet | null; message: string | null };

function attachRun(
  sim: Sim,
  opts: Partial<AutotuneOptions> = {},
  hookOverrides: Partial<AutotuneHooks> = {},
) {
  const progress: AutotuneProgress[] = [];
  const result: { outcome: Outcome | null } = { outcome: null };
  const run = new AutotuneRun(
    {
      pose: () => sim.law.value,
      applyGains: (g) => void (sim.law.gains = g),
      setTargetOffset: (px) => {
        sim.target = { x: sim.base.x + px, y: sim.base.y };
      },
      progress: (p) => progress.push(p),
      finished: (o) => {
        result.outcome = o;
      },
      ...hookOverrides,
    },
    {
      initialGains: DEFAULT_GAINS,
      seed: 5,
      stepPx: 0.02,
      evalSettle: 60,
      evalWindow: 150,
      evalBudget: 24,
      startT: 0,
      ...opts,
    },
  );
  return { run, progress, result };
}

function runToCompletion(sim: Sim, run: AutotuneRun, cap = 30000): number {
  let ticks = 0;
  while (!run.done && ticks < cap) {
    sim.tick(run);
    ticks++;
  }
  return ticks;
}

/** Independent scripted-step cost of a gain set on a FRESH sim — the same
 *  combined objective the run's eval scores (stepped-DOF cost + cross-DOF
 *  regulation), measured outside the optimizer (the smoke test's before/after
 *  yardstick). */
function measureStepCost(gains: GainSet, wait = 0): number {
  const sim = new Sim(gains);
  for (let i = 0; i < 300 + wait; i++) sim.tick(null); // settle at the base target
  sim.target = { x: sim.base.x + 0.02, y: sim.base.y };
  const t0 = sim.t;
  const trace: Record<keyof DofErrors, StepTraceSample[]> = {
    panX: [],
    panY: [],
    verge: [],
    v_shift: [],
  };
  for (let i = 0; i < 200; i++) {
    sim.tick(null);
    for (const dof of DOF_ORDER)
      trace[dof].push({
        t: sim.t - t0,
        error: sim.lastErrors![dof],
        command: sim.law.value.panX,
      });
  }
  let peak = 0;
  for (const s of trace.panX) peak = Math.max(peak, Math.abs(s.error));
  let cost = stepCost(trace.panX);
  for (const dof of DOF_ORDER)
    if (dof !== "panX") cost += regulationCost(trace[dof], peak);
  return cost;
}

/** The law steps every fourth frame here: from each of them the target may jump. */
const cost = (of: GainSet) => [0, 1, 2, 3].reduce((sum, wait) => sum + measureStepCost(of, wait), 0);

const finiteGainSet = (g: GainSet): boolean =>
  gainsToVector(g).every(
    (v) => Number.isFinite(v) && v >= 0,
  );

describe("AutotuneRun — SIMULATION SMOKE TEST", () => {
  it("ends on shares within the limit that cost no more than the default's", () => {
    const sim = new Sim(DEFAULT_GAINS);
    const { run, progress, result } = attachRun(sim);
    const ticks = runToCompletion(sim, run);
    expect(ticks).toBeLessThan(30000); // terminated within the budget
    expect(result.outcome?.phase).toBe("done");
    const gains = result.outcome!.gains!;
    expect(finiteGainSet(gains)).toBe(true);
    for (const v of gainsToVector(gains)) expect(v).toBeLessThanOrEqual(MOST_SHARE);
    // The budget is used up: 24 candidates and the baseline.
    const last = progress[progress.length - 1]!;
    expect(progress.some((p) => p.phase === "eval")).toBe(true);
    expect(last.phase).toBe("done");
    expect(last.evals).toBe(25);
    expect(last.baselineCost).not.toBeNull();
    expect(last.bestCost).not.toBeNull();
    expect(last.bestCost!).toBeLessThanOrEqual(last.baselineCost!);
    expect(cost(gains)).toBeLessThanOrEqual(cost(DEFAULT_GAINS));
  });

  it("ends a third better than the slow shares it started from", () => {
    const slow: GainSet = { pan: 0.15, depth: 0.15, v_shift: 0.15 };
    const sim = new Sim(slow);
    const { run, result } = attachRun(sim, { initialGains: slow });
    runToCompletion(sim, run, 60000);
    expect(cost(result.outcome!.gains!)).toBeLessThan(cost(slow) * 2 / 3);
    expect(result.outcome!.gains!.v_shift).toBe(slow.v_shift); // no jump exercises it
  });

  it("is deterministic per seed (same plant, same gains out)", () => {
    const runOnce = (): GainSet => {
      const sim = new Sim(DEFAULT_GAINS);
      const { run, result } = attachRun(sim, { evalBudget: 12 });
      runToCompletion(sim, run);
      return result.outcome!.gains!;
    };
    expect(runOnce()).toEqual(runOnce());
  });
});

describe("AutotuneRun — abort / starvation (fail closed, never wedge)", () => {
  it("abort finishes 'aborted' with null gains and goes inert", () => {
    const sim = new Sim(DEFAULT_GAINS);
    const { run, result, progress } = attachRun(sim);
    for (let i = 0; i < 50; i++) sim.tick(run);
    run.abort("test abort");
    expect(result.outcome).toEqual({
      phase: "aborted",
      gains: null,
      message: "test abort",
    });
    expect(progress[progress.length - 1]!.phase).toBe("aborted");
    // Inert afterwards: feeds hold, no further terminal callbacks.
    expect(run.feed({ t: 1e6, errors: sim.lastErrors!, scoreOk: true })).toEqual(
      false,
    );
    expect(run.done).toBe(true);
  });

  it("starved() flags a dead sample feed for the session watchdog", () => {
    const sim = new Sim(DEFAULT_GAINS);
    const { run } = attachRun(sim, { starveTimeout: 100 });
    expect(run.starved(50)).toBe(false);
    expect(run.starved(101)).toBe(true); // nothing ever fed
    sim.tick(run);
    expect(run.starved(sim.t + 99)).toBe(false);
    expect(run.starved(sim.t + 101)).toBe(true);
  });

  it("fail() (the watchdog path) finishes 'failed' — never 'aborted' (user action)", () => {
    const sim = new Sim(DEFAULT_GAINS);
    const { run, result, progress } = attachRun(sim);
    for (let i = 0; i < 20; i++) sim.tick(run);
    run.fail("no match samples (match feed stalled)");
    expect(result.outcome).toEqual({
      phase: "failed",
      gains: null,
      message: "no match samples (match feed stalled)",
    });
    expect(progress[progress.length - 1]!.phase).toBe("failed");
    expect(run.done).toBe(true);
  });

  it("a persistent low-score stream fails the run closed", () => {
    const sim = new Sim(DEFAULT_GAINS);
    const { run, result } = attachRun(sim, { starveTimeout: 100 });
    for (let t = 1; t < 300 && !run.done; t++)
      run.feed({ t, errors: sim.lastErrors ?? { panX: 0, panY: 0, verge: 0, v_shift: 0 }, scoreOk: false });
    expect(result.outcome?.phase).toBe("failed");
    expect(result.outcome!.message).toMatch(/no trusted matches/);
  });
});

describe("gain vector plumbing (pure helpers)", () => {
  it("gainsToVector/vectorToGains round-trip", () => {
    const g: GainSet = { pan: 1, depth: 2, v_shift: 3 };
    expect(vectorToGains(gainsToVector(g), g)).toEqual(g);
  });
});
