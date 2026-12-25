// The drift solver against the numpy oracle (fixture: scripts/drift-selfcal.py
// golden), its one-pose-at-a-time form, and the named faults.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  appliedParameters, createDriftAccumulator, driftFault, driftFrom, DRIFT_NOISE, DRIFT_PARAMETERS, enclosed, magnificationFrom, solveDrift,
  type DriftEstimate, type DriftParameter, type MatchSample,
} from "@lib/drift-solve";
import type { PointingDrift } from "@lib/pointing-drift";

type Case = {
  name: string;
  baselineMm: number;
  samples: MatchSample[];
  truth: Record<"L" | "R", Required<PointingDrift> & { magnification: number }>;
  good: boolean[];
  oracle: { names: string[]; theta: number[]; cov: number[][]; sigma: number[]; verdict: Record<string, string>; inliers: boolean[]; faults: string[];
    magnification: Record<"L" | "R", { value: number; sigma: number }> };
};
const { cases } = JSON.parse(readFileSync(new URL("./fixtures/drift-solve.json", import.meta.url), "utf8")) as { cases: Case[] };
const named = (name: string) => cases.find(c => c.name === name)!;
const solve = ({ samples, baselineMm }: Case) => solveDrift(samples, { baselineMm })!;
const NONE = { L: null, R: null };
const truthOf = ({ truth: { L, R } }: Case): Record<DriftParameter, number> =>
  ({ gaze: (L.x + R.x) / 2, vergence: L.x - R.x, tiltL: L.y, tiltR: R.y, rollL: L.roll, rollR: R.roll });
/** Each pose's samples, in order. */
const byPose = ({ samples }: Case) => {
  const poses = new Map<number, MatchSample[]>();
  for (const s of samples) poses.set(s.pose, [...(poses.get(s.pose) ?? []), s]);
  return [...poses.values()];
};

describe("solveDrift", () => {
  it.each(cases)("gives the oracle's answer: $name", c => {
    const r = solve(c);
    expect(c.oracle.names).toEqual(DRIFT_PARAMETERS);
    DRIFT_PARAMETERS.forEach((name, i) => {
      expect(Math.abs(r.parameters[name].value - c.oracle.theta[i]!), name).toBeLessThan(1e-10);
      expect(r.parameters[name].sigma / c.oracle.sigma[i]!, name).toBeCloseTo(1, 8);
      expect(r.parameters[name].verdict, name).toBe(c.oracle.verdict[name]);
      DRIFT_PARAMETERS.forEach((_, j) => expect(Math.abs(r.covariance[i]![j]! - c.oracle.cov[i]![j]!)).toBeLessThan(1e-12));
    });
    for (const eye of ["L", "R"] as const) {
      expect(r.magnification[eye].value).toBeCloseTo(c.oracle.magnification[eye].value, 10);
      expect(r.magnification[eye].sigma / c.oracle.magnification[eye].sigma).toBeCloseTo(1, 8);
    }
    const seen = new Map(r.residuals.map(({ feature, inlier }) => [feature, inlier]));
    expect([...seen.values()]).toEqual(c.oracle.inliers);
  });

  it.each(["0.5 to 20 m", "30 % wrong matches"])("recovers the injected drift, all but the vergence offset: %s", name => {
    const c = named(name), r = solve(c), truth = truthOf(c);
    for (const p of DRIFT_PARAMETERS) {
      if (p === "vergence") continue;
      expect(Math.abs(r.parameters[p].value - truth[p]) / r.parameters[p].sigma, p).toBeLessThan(4.5);
      expect(r.parameters[p].verdict, p).toBe("pinned");
    }
    expect(r.parameters.vergence.verdict).toBe("weak");
    expect(driftFault(r, NONE)).toBeNull();
  });

  it("measures the magnification where the matches spread over the frame, else keeps the stored one", () => {
    const c = named("0.5 to 20 m"), assumed = { L: 9.31, R: 9.34 }, measured = magnificationFrom(solve(c), assumed);
    for (const eye of ["L", "R"] as const) {
      const { value, sigma } = solve(c).magnification[eye];
      expect(measured[eye]).toBeCloseTo(assumed[eye] * value, 12);
      expect(Math.abs(value - c.truth[eye].magnification)).toBeLessThan(4.5 * sigma);
    }
    const good = { value: 0.98, sigma: 0.5e-3 };
    expect(magnificationFrom({ magnification: { L: { ...good, sigma: 3e-3 }, R: { ...good, value: 1.06 } } }, assumed)).toEqual({ L: null, R: null });
  });

  it("known ranges pin the vergence offset", () => {
    const c = named("range known at nine poses"), { vergence } = solve(c).parameters;
    expect(vergence.verdict).toBe("pinned");
    expect(Math.abs(vergence.value - truthOf(c).vergence)).toBeLessThan(4 * vergence.sigma);
  });

  it("the drift removes the residuals of the inliers", () => {
    const { residuals } = solve(named("0.5 to 20 m"));
    const rms = (key: "before" | "after") =>
      Math.sqrt(residuals.filter(r => r.inlier).reduce((s, r) => s + r[key].x ** 2 + r[key].y ** 2, 0) / residuals.length);
    expect(rms("before")).toBeGreaterThan(2e-3);
    expect(rms("after")).toBeLessThan(0.6e-3);
  });

  it("a sample of no weight changes nothing", () => {
    const c = named("0.5 to 20 m"), first = c.samples[0]!;
    const lie = (["L", "R"] as const).map(eye => ({ ...first, eye, feature: 9999, wide: { x: first.wide.x + 1e-3, y: first.wide.y }, weight: 1e-12 }));
    const with_ = solveDrift([...c.samples, ...lie], { baselineMm: c.baselineMm })!;
    expect(with_.parameters.gaze.value).toBeCloseTo(solve(c).parameters.gaze.value, 9);
  });

  it("answers null without samples", () => {
    expect(solveDrift([], { baselineMm: 200 })).toBeNull();
  });
});

describe("driftFault", () => {
  const good = solve(named("0.5 to 20 m"));
  it("one pose cannot pin the pointing", () => {
    expect(driftFault(solve(named("one pose")), NONE)?.code).toBe("drift_unobservable");
    expect(driftFault(null, NONE)?.code).toBe("drift_unobservable");
  });
  it("names the one requirement that is not met", () => {
    const of = (over: Partial<DriftEstimate>) => driftFault({ ...good, ...over }, NONE);
    expect(of({ poses: 5 })).toEqual({ code: "drift_unobservable", requirement: "poses", message: "Too few poses: 5 of the 6 needed." });
    expect(of({ features: 12 })).toMatchObject({ requirement: "features", message: "Too few features: 12 of the 20 needed." });
    expect(of({ coverage: { L: 0.6, R: 0.12 } })).toMatchObject({ requirement: "coverage", message: "Too little of the field: R 12 % of the 25 % needed." });
    const loose = Object.fromEntries(DRIFT_PARAMETERS.map(n => [n, { value: 0, sigma: 3e-3, verdict: "weak" }])) as DriftEstimate["parameters"];
    expect(of({ parameters: loose })).toMatchObject({ requirement: "parameters", message: expect.stringContaining("rollR ± 3.00 mrad") });
  });
  it("one parameter that is not pinned does not hold back the others", () => {
    for (const verdict of ["weak", "inconsistent"] as const)
      expect(driftFault({ ...good, parameters: { ...good.parameters, rollR: { value: 1, sigma: 3e-3, verdict } } }, NONE)).toBeNull();
  });
  it("matches that agree on no drift", () => {
    expect(driftFault(solve(named("unrelated matches")), NONE)?.code).toBe("matches_disagree");
  });
  it("a step past the limit", () => {
    const far = { x: 0, y: good.parameters.tiltL.value + 12e-3 };
    expect(driftFault(good, { L: far, R: null })).toMatchObject({ code: "drift_jump", message: expect.stringContaining("tiltL") });
  });
});

describe("driftFrom", () => {
  it("keeps the current vergence offset while it is weak", () => {
    const est = solve(named("0.5 to 20 m"));
    const { L, R } = driftFrom(est, { L: { x: 3e-3, y: 0 }, R: { x: -1e-3, y: 0 } });
    expect(L!.x - R!.x).toBeCloseTo(4e-3, 12);
    expect((L!.x + R!.x) / 2).toBeCloseTo(est.parameters.gaze.value, 12);
    expect(L!.roll).toBe(est.parameters.rollL.value);
  });
  it("takes it once it is pinned", () => {
    const c = named("range known at nine poses"), est = solve(c);
    const { L, R } = driftFrom(est, NONE);
    expect(L!.x - R!.x).toBeCloseTo(est.parameters.vergence.value, 12);
  });

  it("writes the pinned parameters and nothing else", () => {
    const est = solve(named("0.5 to 20 m"));
    const only = (...names: DriftParameter[]): DriftEstimate => ({ ...est, parameters: Object.fromEntries(DRIFT_PARAMETERS.map(n =>
      [n, { value: 7e-3, sigma: 1e-4, verdict: names.includes(n) ? "pinned" : n === "gaze" ? "weak" : "inconsistent" }])) as DriftEstimate["parameters"] });
    const saved = { L: { x: 1e-3, y: 2e-3, roll: 4e-3 }, R: { x: 3e-3, y: -1e-3 } };
    expect(driftFrom(only("tiltL"), saved)).toEqual({ L: { ...saved.L, y: 7e-3 }, R: saved.R });
    // A record without a roll does not gain one, and an eye never saved stays unsaved.
    expect(driftFrom(only("tiltR"), saved)).toEqual({ L: saved.L, R: { ...saved.R, y: 7e-3 } });
    expect(driftFrom(only("tiltR"), NONE)).toEqual({ L: null, R: { x: 0, y: 7e-3 } });
    expect(driftFrom(only("rollR"), saved).R).toEqual({ ...saved.R, roll: 7e-3 });
    const { L, R } = driftFrom(only("gaze", "tiltL", "tiltR"), saved);
    expect([L!.x + R!.x, L!.x - R!.x, L!.roll, "roll" in R!]).toEqual([expect.closeTo(14e-3, 12), expect.closeTo(-2e-3, 12), 4e-3, false]);
  });
});

/** Two recorded runs, rebuilt from their residuals. */
const { runs } = JSON.parse(readFileSync(new URL("./fixtures/drift-rig-runs.json", import.meta.url), "utf8")) as
  { runs: { name: string; baselineMm: number; field: { x: number; y: number }; samples: MatchSample[] }[] };
const [forward, reverse] = runs.map(({ samples, baselineMm, field }) => solveDrift(samples, { baselineMm, field, noise: { ...DRIFT_NOISE, fovea: 0.04e-3 } })!);

describe("two runs on the rig that found different poses", () => {
  it("pin pan and tilt, whose sigmas cover the difference, and call both rolls inconsistent", () => {
    for (const run of [forward!, reverse!]) {
      expect(appliedParameters(run)).toEqual(["gaze", "tiltL", "tiltR"]);
      expect([run.parameters.rollL.verdict, run.parameters.rollR.verdict]).toEqual(["inconsistent", "inconsistent"]);
      expect(driftFault(run, NONE)).toBeNull();
    }
    for (const name of DRIFT_PARAMETERS) {
      const a = forward!.parameters[name], b = reverse!.parameters[name];
      expect(Math.abs(a.value - b.value) / Math.hypot(a.sigma, b.sigma), name).toBeLessThan(1.5);
    }
  });

  it("cover two thirds of the field", () => {
    for (const { coverage } of [forward!, reverse!]) for (const part of [coverage!.L, coverage!.R]) expect(Math.abs(part - 0.68)).toBeLessThan(0.1);
  });

  it("show the same error of the steering fit where both looked", () => {
    const at = (s: typeof forward) => new Map(s!.pointing.map(p => [`${p.eye}${p.pose}`, p.error.y]));
    const a = at(forward), b = at(reverse), shared = [...a.keys()].filter(k => b.has(k));
    const rms = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0) / v.length);
    expect(rms(shared.map(k => a.get(k)! - b.get(k)!))).toBeLessThan(0.4 * rms(shared.map(k => a.get(k)!)));
  });
});

describe("a steering error that varies smoothly over the field", () => {
  /** Deterministic numbers in [-1, 1]. */
  const random = (seed: number) => { let s = seed * 7919 + 1; return () => ((s = (s * 48271) % 2147483647) / 2147483647) * 2 - 1; };
  it("leaves every sigma of the turns wide enough", () => {
    const { samples, baselineMm } = named("0.5 to 20 m"), clean = solveDrift(samples, { baselineMm })!;
    let within = 0, all = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const r = random(seed), waves = Array.from({ length: 8 }, () => [r() * 15, r() * 15, r() * Math.PI, r() * 0.35e-3]);
      const bent = samples.map(s => {
        const e = waves.map(([kx, ky, phase, size], i) => ({ on: (i % 2 ? "L" : "R") === s.eye, v: size! * Math.cos(kx! * s.angle.x + ky! * s.angle.y + phase!) }));
        return { ...s, offset: { ...s.offset, y: s.offset.y - e.reduce((sum, w) => sum + (w.on ? w.v : 0), 0) } };
      });
      const got = solveDrift(bent, { baselineMm })!;
      for (const name of ["rollL", "rollR"] as const) {
        all++;
        if (Math.abs(got.parameters[name].value - clean.parameters[name].value) < 2 * got.parameters[name].sigma) within++;
      }
    }
    expect(within / all).toBeGreaterThan(0.85);
  });
});

describe("enclosed", () => {
  const field = { x: 0.1, y: 0.1 };
  it("is the outline's part of the field, and nothing for poses on a line", () => {
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, 0]].map(([x, y]) => ({ x: x! / 10, y: y! / 10 }));
    expect(enclosed(corners, field)).toBeCloseTo(1, 12);
    expect(enclosed(corners.slice(0, 3), field)).toBeCloseTo(0.5, 12);
    expect(enclosed([-1, 0, 1].map(x => ({ x: x / 10, y: 0.02 })), field)).toBeCloseTo(0, 12);
    expect(enclosed([], field)).toBe(0);
  });
});

describe("createDriftAccumulator", () => {
  it.each(["0.5 to 20 m", "range known at nine poses"])("agrees with the batch solve on right matches: %s", name => {
    const c = named(name), acc = createDriftAccumulator({ baselineMm: c.baselineMm });
    for (const pose of byPose(c)) expect(acc.add(pose)).toBe("new");
    const batch = solve(c), online = acc.estimate()!;
    for (const p of DRIFT_PARAMETERS) {
      expect(Math.abs(online.parameters[p].value - batch.parameters[p].value), p).toBeLessThan(0.05 * batch.parameters[p].sigma + 1e-9);
      expect(online.parameters[p].verdict).toBe(batch.parameters[p].verdict);
    }
    expect(online).toMatchObject({ poses: 25, features: 100 });
  });

  it("a pose seen again is not a second look", () => {
    const c = named("0.5 to 20 m"), [first] = byPose(c), acc = createDriftAccumulator({ baselineMm: c.baselineMm });
    acc.add(first!);
    const once = acc.estimate()!;
    for (let i = 0; i < 50; i++)
      expect(acc.add(first!.map(s => ({ ...s, pose: i, angle: { x: s.angle.x + 1e-3, y: s.angle.y } })))).toBe("merged");
    const often = acc.estimate()!;
    expect(often.poses).toBe(1);
    expect(often.parameters.tiltL.sigma / once.parameters.tiltL.sigma).toBeCloseTo(1, 2);
    expect(driftFault(often, NONE)?.code).toBe("drift_unobservable");
  });

  it("rejects a pose's wrong matches among right ones", () => {
    const c = named("0.5 to 20 m"), poses = byPose(c), acc = createDriftAccumulator({ baselineMm: c.baselineMm });
    for (const pose of poses) {
      const last = pose.at(-1)!.feature;
      acc.add(pose.map(s => (s.feature === last ? { ...s, wide: { x: s.wide.x + 5e-3, y: s.wide.y - 6e-3 } } : s)));
    }
    const est = acc.estimate()!, truth = truthOf(c);
    expect(est.inlierRatio).toBeGreaterThan(0.7);
    for (const p of ["tiltL", "tiltR", "gaze"] as const)
      expect(Math.abs(est.parameters[p].value - truth[p]) / est.parameters[p].sigma, p).toBeLessThan(5);
  });
});
