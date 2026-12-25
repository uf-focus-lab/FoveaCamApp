// The joint calibration solver against the numpy oracle (fixture:
// scripts/rig-solve.py golden), its adapter to today's records, its checks for a
// model that is not the rig's, and its one-pose-at-a-time form.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Definite, leastSquares, smallestSingularVector } from "@lib/dense";
import { basisSize, columnsOf, projection, type RigCapture, type RigFrame } from "@lib/rig-model";
import { createRigPreview, type RigPreviewEstimate } from "@lib/rig-preview";
import { gazeAt, kernelEye, gazePivot, pointingError, throughPivot, toRecords } from "@lib/rig-records";
import { NoDotsError, solveRig, solveAndJudge, solveRigSync, solvesDisagree, TOLERANCE, type RigProgress } from "@lib/rig-solve";

type Stored = Omit<RigCapture, "frames"> & { frames: (Omit<RigFrame, "dots"> & { dots: number[][] })[] };
type Case = {
  name: string;
  capture: Stored;
  oracle: {
    names: string[]; x: number[]; sigma: number[]; poses: Record<string, number[]>; visits: Record<string, number[]>;
    verdicts: Record<string, string>; derived: Record<string, [number, number]>; faults: string[]; slipped: number[]; dropped: number[][];
    holdout: { poses: number; visits: number; fovea_mrad: number | null; wide_px: number | null };
    checks: {
      lens_px: [number, number]; panel_mm: [number, number]; backlash: [number, number]; apart: Record<string, [number, number, string]>;
      mirror: Record<"L" | "R", { drift: [number, number]; rms: number }>;
    };
    records: null | { steering: Record<"L" | "R", { a2v: number[][]; v2a: number[][]; a2h: number[][]; magnification: number }>;
      error: Record<"L" | "R", { pointing_mrad: Record<string, { rms: number; max: number }>; a2h_px: { rms: number; max: number } }> };
    frame: { index: number; pose: number[]; visit: number[]; pixels: number[][]; columns: number[]; shared: number[][][]; byPose: number[][][]; byVisit: number[][][] };
  };
};
const { cases } = JSON.parse(readFileSync(new URL("./fixtures/rig-solve.json", import.meta.url), "utf8")) as { cases: Case[] };
const named = (name: string) => cases.find(c => c.name === name)!;
const captureOf = ({ capture }: Case): RigCapture => ({ ...capture, frames: capture.frames.map(f => ({ ...f, dots: Float64Array.from(f.dots.flat()) })) });
const poseFrames = (capture: RigCapture) => [...new Set(capture.frames.map(f => f.pose))].map(p => capture.frames.filter(f => f.pose === p));

/** To 1e-9 of the value, or 1e-9 where it is below 1. */
const close = (got: number, want: number, name = "", tolerance = 1e-9) => expect(Math.abs(got - want) / Math.max(1, Math.abs(want)), name).toBeLessThan(tolerance);

describe("solveRigSync", () => {
  it.each(cases)("gives the oracle's answer: $name", c => {
    const r = solveRigSync(captureOf(c)), o = c.oracle, S = o.names.length;
    expect(r.names).toEqual(o.names);
    o.names.forEach((n, i) => {
      close(r.x[i]!, o.x[i]!, n);
      if (o.sigma[i]) expect(Math.sqrt(r.covariance[i * (S + 1)]!) / o.sigma[i]! - 1, n).toBeCloseTo(0, 6);
      else expect(r.covariance[i * (S + 1)]).toBeLessThan(1e-12);
    });
    for (const [p, v] of Object.entries(o.poses)) v.forEach((w, k) => close(r.poses.get(+p)![k]!, w));
    for (const [p, v] of Object.entries(o.visits)) v.forEach((w, k) => close(r.visits.get(+p)![k]!, w));
    for (const [n, [value, sigma]] of Object.entries(o.derived)) { close(r.derived[n]!.value, value, n); close(r.derived[n]!.sigma, sigma, n, 1e-6); }
    expect(r.verdicts).toEqual(o.verdicts);
    expect(r.faults).toEqual(o.faults);
    expect(r.slipped).toEqual(o.slipped);
    expect(r.dropped).toEqual(o.dropped);
    expect(r.holdout.poses).toBe(o.holdout.poses);
    expect(r.holdout.visits).toBe(o.holdout.visits);
    if (o.holdout.fovea_mrad !== null) close(r.holdout.foveaMrad!, o.holdout.fovea_mrad);
    close(r.holdout.widePx!, o.holdout.wide_px!);

    close(r.checks.lensPx.chi2, o.checks.lens_px[1], "lens", 1e-7);
    close(r.checks.panelMm.chi2, o.checks.panel_mm[1], "panel", 1e-7);
    close(r.checks.backlash.value, o.checks.backlash[0]);
    for (const e of ["L", "R"] as const) { close(r.checks.mirror[e].rms, o.checks.mirror[e].rms); close(r.checks.mirror[e].drift.value, o.checks.mirror[e].drift[0]); }
    expect(Object.keys(r.checks.apart).sort()).toEqual(Object.keys(o.checks.apart).sort());
    for (const [n, [distance, sigmas, half]] of Object.entries(o.checks.apart)) {
      close(r.checks.apart[n]!.distance, distance, n, 1e-6); close(r.checks.apart[n]!.sigmas, sigmas, n, 1e-5);
      expect(r.checks.apart[n]!.half).toBe(half);
    }
  }, 30_000);

  it("says where the poses it did not see looked", () => {
    const r = solveRigSync(captureOf(named("two placements"))), { camera } = toRecords(r.x), { sights } = r.holdout;
    expect(sights.length).toBeGreaterThan(0);
    for (const { eye, volts, wide, z } of sights) {
      // Near the lens axis the distortion is a fraction of the 0.2 mrad allowed.
      const [x, y] = gazeAt(r.x, eye, volts, z), said = [(wide[0] - camera.cx) / camera.fx, (wide[1] - camera.cy) / camera.fy], bend = 1 + camera.distortion[0]! * Math.hypot(x / z, y / z) ** 2;
      expect(Math.hypot((x / z) * bend - said[0]!, (y / z) * bend - said[1]!)).toBeLessThan(0.2e-3);
    }
  });

  it("spares sights of both eyes in every placement of one pose", () => {
    const { frames, ...rest } = captureOf(named("no platform, scaled by the baseline"));
    const visitsOf = (pose: number, eye: string) => new Set(frames.filter(f => f.pose === pose && f.camera === eye).map(f => f.visit)).size;
    const poses = [...new Set(frames.map(f => f.pose))].filter(p => visitsOf(p, "L") >= 2 && visitsOf(p, "R") >= 2);
    // Two placements that each had one pose, seen by both eyes three times over.
    const capture = { ...rest, frames: poses.slice(0, 3).flatMap((pose, placement) => [0, 100, 200].flatMap(again => frames.filter(f => f.pose === pose && (f.camera !== "C" || !again)).map(f => ({ ...f, placement, visit: f.visit < 0 ? -1 : f.visit + again })))) };
    const { holdout } = solveRigSync(capture), placements = new Set(capture.frames.map(f => f.placement));
    expect(holdout).toMatchObject({ poses: 0, visits: 2 * placements.size });
    for (const eye of ["L", "R"]) expect(new Set(holdout.sights.filter(s => s.eye === eye).map(s => s.placement))).toEqual(placements);
  });

  it("gives the solve of every picture, judged by one that saw fewer", () => {
    const capture = captureOf(named("two placements")), whole = solveRigSync(capture, { holdOut: false }), fewer = solveRigSync(capture), r = solveAndJudge(capture);
    expect(r.x).toEqual(whole.x);
    expect(r.verdicts).toEqual(whole.verdicts);
    expect(r.holdout).toEqual(fewer.holdout);
    expect(r.holdout.x).toEqual(fewer.x);
    expect(r.faults).not.toContain("solves_disagree");
    const moved = (by: number) => ({ ...whole, x: whole.x.map((v, i) => (whole.names[i] === "L.rx" ? fewer.x[i]! + by : v)) });
    expect([1e-4, 2e-3].map(by => solvesDisagree(moved(by), fewer))).toEqual([false, true]);
  });

  it("differentiates as the oracle does", () => {
    const c = named("two placements"), { frame, x } = c.oracle, capture = captureOf(c), f = capture.frames[frame.index]!;
    const view = projection(Float64Array.from(x), capture.half, f, frame.pose, frame.visit), K = basisSize(f.camera);
    expect(columnsOf(f.camera, f.placement)).toEqual(frame.columns);
    const uv = new Float64Array(2), du = new Float64Array(K), dv = new Float64Array(K);
    frame.pixels.forEach((want, i) => {
      view.rows(f.dots[4 * i]!, f.dots[4 * i + 1]!, uv, du, dv);
      want.forEach((w, k) => close(uv[k]!, w));
      [du, dv].forEach((d, k) => [...frame.shared[i]![k]!, ...frame.byPose[i]![k]!, ...frame.byVisit[i]![k]!].forEach((w, a) =>
        close(d.reduce((sum, v, b) => sum + v * view.moves[a * K + b]!, 0), w, `${k} ${a}`)));
    });
  });

  it("holds what the markers leave loose at the previous record", () => {
    const previous = solveRigSync(captureOf(named("two placements"))), alone = solveRigSync(captureOf(named("markers")));
    const r = solveRigSync(captureOf(named("markers")), { previous });
    const at = r.names.indexOf("L.d"), sigma = (s: { x: Float64Array; covariance: Float64Array }) => Math.sqrt(s.covariance[at * (s.x.length + 1)]!);
    expect(r.verdicts["L.d"]).toBe("unobservable");              // still what this capture alone could say
    expect(sigma(r)).toBeLessThanOrEqual(sigma(previous) * 1.001);
    expect(sigma(alone)).toBeGreaterThan(5 * sigma(previous));
  });

  it("does not call pinned what a flaw of the rig has moved", () => {
    const c = named("a lens, a mirror and a platform the model does not know"), r = solveRigSync(captureOf(c));
    expect(r.faults).toEqual(expect.arrayContaining(["halves_disagree", "lens_shape", "mirror_drift"]));
    for (const n of Object.keys(TOLERANCE)) if (n.startsWith("wide.")) expect(r.verdicts[n], n).not.toBe("pinned");
  });

  it("names a placement without a wide view", () => {
    const capture = captureOf(named("two placements"));
    capture.frames = capture.frames.filter(f => f.camera !== "C" || f.placement === 0);
    expect(() => solveRigSync(capture)).toThrow(NoDotsError);
  });
});

describe("solveRig", () => {
  it("reports every iteration and gives the same answer", async () => {
    const capture = captureOf(named("one placement")), seen: RigProgress[] = [];
    const r = await solveRig(capture, { onProgress: p => seen.push(p) });
    expect(r.x).toEqual(solveRigSync(capture).x);
    expect([...new Set(seen.map(p => p.stage))]).toEqual(["wide", "eyes", "together", "refine", "review"]);
    expect(r.iterations).toBe(seen.length - 1);
  });

  it("stops between iterations", async () => {
    const stop = new AbortController();
    let steps = 0;
    const solving = solveRig(captureOf(named("one placement")), { signal: stop.signal, onProgress: () => { if (++steps === 3) stop.abort(); } });
    await expect(solving).rejects.toMatchObject({ name: "AbortError" });
    expect(steps).toBe(3);
  });
});

describe("createRigPreview", () => {
  it("turns parameters from unobservable to what the whole capture says", () => {
    const capture = captureOf(named("two placements")), preview = createRigPreview(capture), RANK = ["pinned", "weak", "unobservable"];
    const seen = poseFrames(capture).map(frames => preview.add(frames)!), last = seen.at(-1)!, whole = solveRigSync(capture, { holdOut: false });
    expect(seen[0]!.verdicts["wide.f"]).toBe("unobservable");
    expect(seen[0]!.verdicts["L.z"]).toBe("unobservable");
    const loose = (r: RigPreviewEstimate) => Object.values(r.verdicts).reduce((sum, v) => sum + RANK.indexOf(v), 0);
    expect(loose(seen[8]!)).toBeLessThan(loose(seen[0]!));
    expect(loose(last)).toBeLessThan(loose(seen[8]!));
    expect(last.verdicts).toEqual(whole.verdicts);
    for (const n of Object.keys(TOLERANCE)) {
      const i = last.names.indexOf(n), sigma = Math.sqrt(whole.covariance[i * (whole.x.length + 1)]!);
      expect(Math.abs(last.x[i]! - whole.x[i]!) / sigma, n).toBeLessThan(0.5);
    }
    const { coverage } = last, sum = (a: Uint32Array) => a.reduce((s, v) => s + v, 0);
    expect(coverage.poses).toBe(poseFrames(capture).length);
    expect(sum(coverage.sensor)).toBe(capture.frames.reduce((s, f) => s + (f.camera === "C" ? f.dots.length / 4 : 0), 0));
    expect(sum(coverage.travel.L)).toBe(capture.frames.filter(f => f.camera === "L").length);
  });

  it("leaves out a pose without a wide view, and works without a platform", () => {
    const capture = captureOf(named("no platform, scaled by the baseline")), preview = createRigPreview(capture), poses = poseFrames(capture);
    expect(preview.add(poses[0]!.filter(f => f.camera !== "C"))).toBeNull();
    let r: RigPreviewEstimate | null = null;
    for (const frames of poses) r = preview.add(frames);
    expect(r!.coverage.poses).toBe(poses.length);
    expect(r!.medianResidual).toBeLessThan(2);
  });
});

describe("toRecords", () => {
  const c = named("two placements"), records = toRecords(Float64Array.from(c.oracle.x)), want = c.oracle.records!;
  it("writes the oracle's records", () => {
    for (const e of ["L", "R"] as const) {
      const got = records.steering[e], w = want.steering[e];
      for (const k of ["a2v", "v2a", "a2h"] as const) w[k].forEach((row, i) => row.forEach((v, j) => close(got[k][i]![j]!, v, `${e} ${k} ${i} ${j}`)));
      close(got.magnification, w.magnification);
      for (const [z, s] of Object.entries(want.error[e].pointing_mrad)) close(records.error[e].pointingMrad[z]!.rms, s.rms, z);
      close(records.error[e].a2hPx.max, want.error[e].a2h_px.max);
    }
  });
  it("is right at the working depth and says how wrong elsewhere", () => {
    for (const e of ["L", "R"] as const) {
      expect(records.error[e].pointingMrad["3000"]!.rms).toBeLessThan(0.1);
      expect(records.error[e].pointingMrad["1500"]!.rms).toBeGreaterThan(0.3);
    }
    expect(kernelEye([0, 0], 1000, 200, "L")[0]).toBeCloseTo(Math.atan(0.1), 12);
  });
  it("points right at every depth once each eye's direction goes through its pivot", () => {
    const x = Float64Array.from(c.oracle.x), { workingMm, rig: { baselineMm } } = records, wide = [-0.08, 0, 0.08].flatMap(a => [-0.06, 0, 0.06].map(b => [a, b] as const));
    for (const e of ["L", "R"] as const)
      for (const z of [1000, 1500, 6000, 1e6]) {
        const error = pointingError(x, records.steering[e], baselineMm, e, z, wide, 150, d => throughPivot(d, z, e, { pivot: gazePivot(x, e), baselineMm, workingMm }));
        expect(error.rms, `${e} ${z}`).toBeLessThan(0.1);
      }
    const same = throughPivot([0.1, 0.05], workingMm, "L", { pivot: [-104, 3, 22], baselineMm, workingMm });
    expect(same[0]).toBeCloseTo(0.1, 12); expect(same[1]).toBeCloseTo(0.05, 12);
  });
});

describe("dense", () => {
  it("solves, inverts, and finds the direction a matrix loses", () => {
    const a = Float64Array.from([4, 1, 0, 1, 3, 1, 0, 1, 2]), d = new Definite(a, 3), x = d.solve([1, 2, 3]), inverse = d.inverse();
    for (let i = 0; i < 3; i++) {
      expect([0, 1, 2].reduce((s, j) => s + a[3 * i + j]! * x[j]!, 0)).toBeCloseTo(i + 1, 12);
      for (let k = 0; k < 3; k++) expect([0, 1, 2].reduce((s, j) => s + a[3 * i + j]! * inverse[3 * j + k]!, 0)).toBeCloseTo(i === k ? 1 : 0, 12);
    }
    const lost = smallestSingularVector([[1, 0, 0, 1], [0, 1, 0, 1], [1, 1, 0, 2]].map(v => Float64Array.from(v)));
    expect(Math.abs(lost[0]! + lost[2]!) + Math.abs(lost[1]! + lost[2]!)).toBeLessThan(1e-12);
    expect(leastSquares([[1, 0], [1, 1], [1, 2]], [[1], [3], [5]]).flat().map(v => +v.toFixed(12))).toEqual([1, 2]);
  });
});
