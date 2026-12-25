// The self-calibration sequence on a simulated rig: three pinhole cameras, a
// scene of varying depth, and match answers computed from the geometry the
// spec states (docs/spec/application/calibration.md#drift-equations).

import { describe, expect, it, vi } from "vitest";
import type { Point2d } from "core/Geometry";
import { ConnectorError } from "@lib/connector/types";
import { DRIFT_PARAMETERS } from "@lib/drift-solve";
import { EYES, type Eye } from "@lib/eyes";
import { withDrift, type EyeDrifts, type PointingDrift } from "@lib/pointing-drift";
import type { TileMatchAnswer } from "@lib/tile-match";
import type { SelfCalibration } from "@modules/calibrate-drift/contract";
import { createSelfCalibration, type SelfCalibrationRig } from "@modules/calibrate-drift/self-calibrate";
import {
  aimAt, arrowsOf, clipRange, inverseDepthOf, located, lookWindow, MAX_ARROWS, planLooks, type MatchView,
} from "@modules/calibrate-drift/self-calibrate-plan";

const BASELINE = 200, FOCAL = { x: 3200, y: 3165 }, CENTER = { x: 720, y: 540 }, ZOOM = 9;
const SIZE = { width: 1440, height: 1080 }, HALF = { x: 80, y: 60 };
const NONE: EyeDrifts = { L: null, R: null };
const TRUTH: Record<Eye, Required<PointingDrift>> = {
  L: { x: 3e-3, y: -2e-3, roll: 6e-3 }, R: { x: 1e-3, y: 2.5e-3, roll: -4e-3 },
};
const sign = (eye: Eye) => (eye === "L" ? 1 : -1);

/** The frame sits off its homography by a shift, as a calibrated one does. */
const H = [1, 0, 6, 0, 1, -4, 0, 0, 1];
const view: MatchView = {
  toDirection: p => ({ x: (p.x - CENTER.x) / FOCAL.x, y: (p.y - CENTER.y) / FOCAL.y }),
  toPixel: d => ({ x: d.x * FOCAL.x + CENTER.x, y: d.y * FOCAL.y + CENTER.y }),
  toFrame: d => view.toPixel(d),
  homography: () => H,
  foveaSize: { L: SIZE, R: SIZE },
  focal: FOCAL,
  zoom: { L: ZOOM, R: ZOOM },
};

/** Deterministic noise in [-1, 1]. */
function noise(seed: number) {
  let s = seed;
  return () => ((s = (s * 48271) % 2147483647) / 2147483647) * 2 - 1;
}

function simulate(over: { truth?: Record<Eye, PointingDrift>; saved?: EyeDrifts; inverse?: (w: Point2d) => number; blind?: (raw: Point2d) => boolean;
                          range?: number; jitter?: number } = {}) {
  const { truth = TRUTH, saved = NONE, inverse = w => 1 / (4000 + 9000 * (w.x + 0.2)), blind = () => false, range = 0.17, jitter = 0.1e-3 } = over;
  const random = noise(7);
  let at: Record<Eye, Point2d> = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } }, real = at, halted = false;
  const moves: Record<Eye, Point2d>[] = [];
  /** Offset in the fovea (tangent) of the scene point the wide camera sees at `w`. */
  const offset = (eye: Eye, w: Point2d): Point2d => {
    const ray = withDrift(real[eye], truth[eye]), roll = truth[eye].roll ?? 0;
    const e = { x: w.x + (sign(eye) * BASELINE * inverse(w)) / 2 - Math.tan(ray.x), y: w.y - Math.tan(ray.y) };
    const k = 1 + roll * roll;
    return { x: (e.x + roll * e.y) / k, y: (e.y - roll * e.x) / k };
  };
  const answer = (eye: Eye, look: { x: [number, number]; y: [number, number] }, tiles: boolean): TileMatchAnswer => {
    // The wide pixel the frame center lies on, by fixed point over depth.
    let w = view.toDirection({ x: (look.x[0] + look.x[1]) / 2, y: (look.y[0] + look.y[1]) / 2 });
    for (let i = 0; i < 30; i++) {
      const o = offset(eye, w);
      w = { x: w.x - o.x, y: w.y - o.y };
    }
    const px = view.toPixel(w);
    if (blind(real[eye]) || px.x < look.x[0] || px.x > look.x[1] || px.y < look.y[0] || px.y > look.y[1]) return { epoch: 1, frame: null, tiles: [] };
    const out: TileMatchAnswer = { epoch: 1, frame: { at: px, score: 0.9, second: 0.4 }, tiles: [] };
    if (tiles)
      for (let j = Math.ceil((px.y - 42) / 20); j * 20 < px.y + 42; j++)
        for (let i = Math.ceil((px.x - 62) / 20); i * 20 < px.x + 62; i++) {
          const wide = { x: i * 20, y: j * 20 }, o = offset(eye, view.toDirection(wide));
          out.tiles.push({
            id: j * 10_000 + i, wide, score: 0.95,
            fovea: { x: SIZE.width / 2 + 6 + (o.x + 0.02e-3 * random()) * FOCAL.x * ZOOM, y: SIZE.height / 2 - 4 + (o.y + 0.02e-3 * random()) * FOCAL.y * ZOOM },
          });
        }
    return out;
  };
  const rig: SelfCalibrationRig = {
    view, baselineMm: BASELINE, saved,
    magnification: { L: ZOOM, R: null },
    reaches: (_, raw) => Math.max(Math.abs(raw.x), Math.abs(raw.y)) <= range,
    async move(raw, signal) {
      signal.throwIfAborted();
      if (halted) throw new ConnectorError("halted", "The mirror output is switched off.");
      moves.push(raw);
      const own = (p: Point2d) => ({ x: p.x + jitter * random(), y: p.y + jitter * random() });
      at = raw;
      real = { L: own(raw.L), R: own(raw.R) };
      return at;
    },
    async match(asks, { tiles, frames }) {
      const of = (eye: Eye) => Array.from({ length: frames }, () => answer(eye, asks[eye].look, tiles));
      return { L: of("L"), R: of("R") };
    },
    ended: () => (halted ? new ConnectorError("halted", "The mirror output is switched off.") : null),
    matchMs: () => ({ L: { count: 6, mean: 20, max: 30 }, R: null }),
    close: vi.fn(),
  };
  const states: SelfCalibration[] = [];
  const cal = createSelfCalibration({ blocked: () => null, open: async () => rig, publish: s => states.push(s) });
  return { cal, rig, states, moves, halt: () => (halted = true) };
}

const wanted = (t: Record<Eye, Required<PointingDrift>>) =>
  ({ gaze: (t.L.x + t.R.x) / 2, vergence: t.L.x - t.R.x, tiltL: t.L.y, tiltR: t.R.y, rollL: t.L.roll, rollR: t.R.roll });

describe("the plan", () => {
  it("walks the grid row by row, top row last, and adds eight looks at a known target", () => {
    const { looks, points } = planLooks({ x: 0.13, y: 0.11 }, 5, 5, false);
    expect(looks).toHaveLength(25);
    expect(looks[0]!.gaze.x).toBeCloseTo(-0.13, 12);
    expect(looks[0]!.gaze.y).toBeCloseTo(0.11, 12);
    expect(points[0]!.tilt).toBeCloseTo((-0.11 * 180) / Math.PI, 12);
    expect(looks[5]!.gaze.x).toBeCloseTo(0.13, 12);
    const known = planLooks({ x: 0.13, y: 0.11 }, 5, 5, true).looks;
    expect(known).toHaveLength(33);
    expect(known.slice(25).every(l => l.point === null)).toBe(true);
    expect(planLooks({ x: 0.13, y: 0.11 }, 4, 4, true).looks).toHaveLength(25);
  });

  it("shrinks the range to what both eyes reach", () => {
    const range = { x: 0.13, y: 0.11 };
    expect(clipRange(range, () => true)).toBe(range);
    const clipped = clipRange(range, g => Math.abs(g.x) <= 0.065);
    expect(clipped.x).toBeCloseTo(0.065, 4);
    expect(clipped.y / clipped.x).toBeCloseTo(0.11 / 0.13, 9);
  });

  it("aims both eyes at one point, reads its depth back, and searches where it can be", () => {
    const saved = { L: { x: 4e-3, y: 1e-3, roll: 5e-3 }, R: { x: -2e-3, y: -3e-3 } }, gaze = { x: 0.08, y: -0.05 }, inverse = 1 / 3000;
    const raw = aimAt(gaze, inverse, BASELINE, saved), px = view.toPixel({ x: Math.tan(gaze.x), y: Math.tan(gaze.y) });
    expect(inverseDepthOf({ L: px, R: px }, raw, BASELINE, saved, view)).toBeCloseTo(inverse, 9);
    for (const eye of EYES) {
      expect(Math.tan(withDrift(raw[eye], saved[eye]).x) - Math.tan(gaze.x)).toBeCloseTo((sign(eye) * BASELINE * inverse) / 2, 12);
      const near = lookWindow(eye, raw[eye], inverse, BASELINE, saved, view), any = lookWindow(eye, raw[eye], null, BASELINE, saved, view);
      for (const { x, y } of [near, any]) {
        expect(px.x).toBeGreaterThan(x[0]);
        expect(px.x).toBeLessThan(x[1]);
        expect((y[0] + y[1]) / 2).toBeCloseTo(px.y, 6);
      }
      expect(any.x[1] - any.x[0]).toBeGreaterThan(near.x[1] - near.x[0] + 300);
    }
  });

  it("a frame counts when it scores well and nothing else comes near", () => {
    const at = { x: 0, y: 0 };
    expect(located({ frame: null })).toBe(false);
    expect(located({ frame: { at, score: 0.8, second: 0.5 } })).toBe(true);
    expect(located({ frame: { at, score: 0.8, second: 0.78 } })).toBe(false);
    expect(located({ frame: { at, score: 0.4, second: 0.1 } })).toBe(false);
  });

  it("thins the arrows evenly", () => {
    const residual = { pose: 0, feature: 0, eye: "L" as const, wide: { x: 0.1, y: 0 }, before: { x: 1e-3, y: 2e-3 }, after: { x: 0, y: 0 }, inlier: true };
    expect(arrowsOf(Array(1300).fill(residual), view)).toHaveLength(MAX_ARROWS);
    const [arrow] = arrowsOf([residual], view);
    expect(arrow!.at.x).toBeCloseTo(1040, 9);
    expect(arrow!.before.x).toBeCloseTo(3.2, 9);
  });
});

describe("a run", () => {
  it("finds the drift of a rig nobody has corrected, but not the vergence offset", async () => {
    const { cal, states, rig, moves } = simulate();
    const result = await cal.run({});
    expect(result).toMatchObject({ sampled: 25, skipped: 0, fault: null });
    const truth = wanted(TRUTH);
    for (const name of DRIFT_PARAMETERS) {
      if (name === "vergence") continue;
      const { value, sigma, verdict } = result.estimate![name];
      expect(verdict, name).toBe("pinned");
      expect(Math.abs(value - truth[name]), name).toBeLessThan(4 * sigma);
    }
    expect(result.estimate!.vergence.verdict).toBe("weak");
    expect(rig.close).toHaveBeenCalledOnce();
    expect(moves.length).toBeGreaterThan(25);
    const last = states.at(-1)!;
    expect(last).toMatchObject({ phase: "idle", total: 25, poses: 25, lastFault: null });
    expect(last.grid!.points.every(p => p.state === "sampled")).toBe(true);
    expect(last.residuals.length).toBeLessThanOrEqual(MAX_ARROWS);
    const drift = cal.result(NONE);
    expect(drift.L!.roll).toBeCloseTo(TRUTH.L.roll, 3);
    expect(drift.L!.x - drift.R!.x).toBeCloseTo(0, 12);
  });

  it("measures the whole drift again from a saved one", async () => {
    const saved: EyeDrifts = { L: { x: 2.5e-3, y: -1.5e-3, roll: 5e-3 }, R: { x: 1.5e-3, y: 2e-3, roll: -3e-3 } };
    const { cal } = simulate({ saved });
    await cal.run({});
    const { L, R } = cal.result(saved);
    expect((L!.x + R!.x) / 2).toBeCloseTo(2e-3, 3);
    expect(L!.y).toBeCloseTo(TRUTH.L.y, 3);
    expect(L!.x - R!.x).toBeCloseTo(1e-3, 12);
  });

  it("a target of known range pins the vergence offset", async () => {
    const { cal } = simulate({ inverse: () => 1 / 5000 });
    const { estimate, sampled } = await cal.run({ knownRange: 5 });
    expect(sampled).toBe(33);
    expect(estimate!.vergence.verdict).toBe("pinned");
    expect(Math.abs(estimate!.vergence.value - wanted(TRUTH).vergence)).toBeLessThan(4 * estimate!.vergence.sigma);
    const { L, R } = cal.result(NONE);
    expect(L!.x - R!.x).toBeCloseTo(estimate!.vergence.value, 12);
    // One tape measured every feature on the target: its error does not average away.
    expect(estimate!.vergence.sigma).toBeGreaterThan((BASELINE * 10) / 5000 ** 2);
    const near = simulate({ inverse: () => 1 / 2000 });
    expect((await near.cal.run({ knownRange: 2 })).estimate!.vergence.verdict).toBe("weak");
  });

  it("skips a pose without a match and goes on", async () => {
    const { cal, states } = simulate({ blind: raw => raw.x > 0.1 });
    const result = await cal.run({});
    expect(result).toMatchObject({ skipped: 5, sampled: 20, fault: null });
    const last = states.at(-1)!;
    expect(last.lastFault!.code).toBe("no_match");
    expect(last).toMatchObject({ visited: 25, poses: 20, found: { L: 20, R: 20 }, matchMs: { L: { max: 30 }, R: null } });
    expect(last.coverage!.L).toBeCloseTo(0.75, 1);
    expect(last.applies).toEqual(DRIFT_PARAMETERS.filter(name => name !== "vergence"));
    expect(last.errorMap!.L.y.some(v => v === null)).toBe(true);
    expect(states.at(-1)!.grid!.points.filter(p => p.state === "skipped")).toHaveLength(5);
  });

  it("poses on one line are too little of the field, by name", async () => {
    const { cal, states } = simulate({ blind: raw => Math.abs(raw.y) > 0.09 || Math.abs(raw.y) < 0.03 || raw.y > 0 });
    const line = await cal.run({ cols: 9 });
    expect(line.sampled).toBeGreaterThanOrEqual(6);
    expect(line.fault).toMatchObject({ code: "drift_unobservable", requirement: "coverage" });
    expect(states.at(-1)!.visited).toBe(45);
  });

  it("goes back once to what a still light hid", async () => {
    const { cal, rig, states } = simulate(), match = rig.match;
    rig.match = async (asks, options, signal) => {
      const answers = await match(asks, options, signal);
      if (options.still) return answers;
      return { L: answers.L.map(a => ({ ...a, frame: a.frame && { ...a.frame, score: 0.4 } })), R: answers.R };
    };
    expect(await cal.run({})).toMatchObject({ sampled: 25, skipped: 0, fault: null });
    expect(states.at(-1)!.grid!.points.every(p => p.state === "sampled" && !p.fault)).toBe(true);
    expect(states.some(s => s.index === 1 && s.poses > 0)).toBe(true);
  });

  it("converges on a near scene at the edge of the range by looking a little further in", async () => {
    const { cal, moves } = simulate({ range: 0.14, inverse: () => 1 / 3000 });
    expect(await cal.run({})).toMatchObject({ sampled: 25, skipped: 0 });
    expect(Math.max(...moves.flatMap(m => [m.L.x, -m.L.x, m.R.x, -m.R.x]))).toBeLessThanOrEqual(0.14);
  });

  it("a scene no eye can place leaves nothing to apply", async () => {
    const { cal } = simulate({ blind: () => true });
    expect(await cal.run({})).toMatchObject({ sampled: 0, estimate: null, fault: { code: "drift_unobservable" } });
    expect(() => cal.result(NONE)).toThrow(expect.objectContaining({ code: "drift_unobservable" }));
  });

  it("stop ends it, keeps the samples and closes the nodes", async () => {
    const { cal, states, rig } = simulate();
    const run = cal.run({});
    const failed = expect(run).rejects.toMatchObject({ code: "stopped" });
    while ((states.at(-1)?.poses ?? 0) < 3) await Promise.resolve();
    await cal.stop();
    await failed;
    const last = states.at(-1)!;
    expect(last).toMatchObject({ phase: "idle", lastFault: { code: "stopped" } });
    expect(last.samples).toBeGreaterThan(0);
    expect(cal.active).toBe(false);
    expect(rig.close).toHaveBeenCalledOnce();
    expect(() => cal.result(NONE)).toThrow(expect.objectContaining({ code: "drift_unobservable" }));
  });

  it("mirrors switched off end the run by name instead of skipping every pose", async () => {
    const { cal, states, halt } = simulate();
    const run = cal.run({});
    const failed = expect(run).rejects.toMatchObject({ code: "halted" });
    while ((states.at(-1)?.poses ?? 0) < 2) await Promise.resolve();
    halt();
    await failed;
    expect(states.at(-1)!.poses).toBeLessThan(4);
  });

  it("refuses bad numbers, a second run and a blocked start before anything moves", async () => {
    const { cal, moves } = simulate();
    for (const bad of [{ cols: 1 }, { rows: 2.5 }, { rangeX: 0.5 }, { knownRange: 0 }, { rangeY: Number.NaN }])
      expect(() => cal.run(bad)).toThrow(expect.objectContaining({ code: "invalid_args" }));
    expect(moves).toEqual([]);
    const run = cal.run({});
    expect(() => cal.run({})).toThrow(expect.objectContaining({ code: "busy" }));
    expect(() => cal.result(NONE)).toThrow(expect.objectContaining({ code: "busy" }));
    await run;
    const blocked = createSelfCalibration({ blocked: () => ({ code: "halted", message: "off" }), open: vi.fn(), publish: vi.fn() });
    expect(() => blocked.run({})).toThrow(expect.objectContaining({ code: "halted" }));
  });

  it("a jump past the limit is named and applies nothing", async () => {
    const { cal } = simulate({ truth: { L: { x: 0, y: 12e-3, roll: 0 }, R: { x: 0, y: 0, roll: 0 } } });
    expect((await cal.run({})).fault).toMatchObject({ code: "drift_jump", message: expect.stringContaining("tiltL") });
  });
});
