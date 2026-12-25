// The drift solver against the numpy oracle (fixture: scripts/drift-selfcal.py
// golden), its one-pose-at-a-time form, and the named faults.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createDriftAccumulator, driftFault, driftFrom, DRIFT_PARAMETERS, magnificationFrom, solveDrift,
  type DriftParameter, type MatchSample,
} from "@lib/drift-solve";
import type { PointingDrift } from "@lib/pointing-drift";

type Case = {
  name: string;
  baselineMm: number;
  samples: MatchSample[];
  truth: Record<"L" | "R", Required<PointingDrift> & { magnification: number }>;
  good: boolean[];
  oracle: { names: string[]; theta: number[]; cov: number[][]; verdict: Record<string, string>; inliers: boolean[]; faults: string[];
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
      expect(r.parameters[name].sigma / Math.sqrt(c.oracle.cov[i]![i]!), name).toBeCloseTo(1, 8);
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
    const c = named("range known at five poses"), { vergence } = solve(c).parameters;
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
  it("a weak parameter of an apply is named", () => {
    const weak = { ...good, parameters: { ...good.parameters, rollR: { value: 0, sigma: 3e-3, verdict: "weak" as const } } };
    expect(driftFault(weak, NONE)).toEqual({ code: "drift_unobservable", message: "Not pinned: rollR ± 3.00 mrad." });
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
    expect(L.x - R.x).toBeCloseTo(4e-3, 12);
    expect((L.x + R.x) / 2).toBeCloseTo(est.parameters.gaze.value, 12);
    expect(L.roll).toBe(est.parameters.rollL.value);
  });
  it("takes it once it is pinned", () => {
    const c = named("range known at five poses"), est = solve(c);
    const { L, R } = driftFrom(est, NONE);
    expect(L.x - R.x).toBeCloseTo(est.parameters.vergence.value, 12);
  });
});

describe("createDriftAccumulator", () => {
  it.each(["0.5 to 20 m", "range known at five poses"])("agrees with the batch solve on right matches: %s", name => {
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
