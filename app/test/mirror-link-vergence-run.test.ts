// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Who owns the loop, how long it runs, and what a write or a stop does to the pose.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VergenceResult } from "core/Tracker";
import type { MotionSession } from "@orchestrator/motion-session";
import { mirrorLink } from "@modules/mirror-link/contract";
import { createPose } from "@modules/mirror-link/pose";
import { clampAutoVergenceTimeout } from "@modules/mirror-link/vergence-timeout";
import { createVergenceRun, type VergenceRunDeps } from "@modules/mirror-link/vergence-run";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const TIMEOUT_MS = 2000;
/** An angle is a hundredth of its volts. */
const PLANNED = {
  volts: ({ x, y }: { x: number; y: number }) => ({ x: x * 100, y: y * 100 }),
  angle: ({ x, y }: { x: number; y: number }) => ({ x: x / 100, y: y / 100 }),
};

/** Every call the loop makes, in order; `set` is what the node was last written. */
function make({ camera = true } = {}) {
  const calls: string[] = [];
  const state = structuredClone(mirrorLink.state) as any;
  Object.assign(state, { baseline: 200, auto_vergence_timeout_s: TIMEOUT_MS / 1000 });
  const telemetry: any = {};
  const undistort = { focal: { x: 1000, y: 1000 }, center: { x: 500, y: 500 } };
  const triple = camera ? {
    undistort, magnification: { L: 2, R: 2 }, zoomOverride: null,
    planned: { L: PLANNED, R: PLANNED },
    conv: { A2P: { C: ({ x, y }: { x: number; y: number }) => ({ x: x * 1000, y: y * 1000 }) } },
  } as any : null;
  const is = { held: false, yields: false, halted: false, fails: null as "declare" | "tap" | "link" | null };
  const lost = (step: typeof is.fails) => { if (is.fails === step) throw new Error("no such node"); };
  const short = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
  const motion = {
    lease: { setTrack() {}, shortfall: short }, halted: false, aimable: true,
    follow: (eye: string, target: object) => { calls.push(`${eye} follows ${"track" in target ? "its track" : "the pose"}`); return true; },
  } as unknown as MotionSession;
  const s = {
    state, telemetry: (patch: object) => void Object.assign(telemetry, patch),
    setState: (key: string, value: unknown) => { state[key] = value; if (key !== "auto_vergence") calls.push(`${key} = ${value}`); },
  } as any;
  let set: any = null, answer: (r: VergenceResult) => void = () => {};
  const pose = createPose({
    idle: { send: (_targets, follow) => follow() },
    s, triple: () => triple, motion: () => motion,
    engaged: () => run.engaged, looping: () => run.looping, scanning: () => false,
  });
  const run = createVergenceRun({
    s, pose, optics: () => triple,
    nodes: {
      declare() { const loop = run.declared(); if (loop) { lost("declare"); set = loop.params.set; } calls.push(loop ? "nodes on" : "nodes off"); },
      tell: params => { set = params.set; calls.push(params.hold ? "held" : "told"); },
      strip() {}, scales() {},
      tap: read => { lost("tap"); answer = read; return () => void calls.push("untap"); },
    },
    tracks: { link() { lost("link"); calls.push("tracks on"); }, drop: () => void calls.push("tracks off") },
    hold: () => is.held, yields: () => is.yields, halted: () => is.halted,
    queue: op => void op(), moved: () => {},
  } satisfies VergenceRunDeps);
  run.sees({ wide: { width: 1000, height: 1000 }, fovea: { width: 500, height: 500 } });
  return {
    calls, state, telemetry, pose, run, is, short,
    node: () => set,
    /** The node's answer after write `n`, its last unless named, moved to `dof`. */
    answers: (dof: { panX?: number; verge?: number }, n = set.n, found: object = {}) => answer({
      verdict: "stepped", settled: false, set: n, pairs: 0, repeating: false,
      dof: { panX: 0, panY: 0, verge: 0, v_shift: 0, ...dof }, ...found,
    } as unknown as VergenceResult),
    took(what: () => void) { calls.length = 0; what(); return [...calls]; },
  };
}

describe("the loop's owner", () => {
  it("automatic, runs its time out; a new target renews it, the same one does not", () => {
    const { run } = make();
    run.startAutomatic(1);
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    run.startAutomatic(2);
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    expect(run.engaged).toBe(true);
    run.startAutomatic(2);
    vi.advanceTimersByTime(1);
    expect(run.engaged).toBe(false);
  });

  it("keeps the time it started with; the next run takes the one set since", () => {
    const { run, state } = make();
    run.startAutomatic(1);
    state.auto_vergence_timeout_s = .5;
    vi.advanceTimersByTime(TIMEOUT_MS - 1);
    expect(run.engaged).toBe(true);
    vi.advanceTimersByTime(1);
    expect(run.engaged).toBe(false);
    run.startAutomatic(2);
    vi.advanceTimersByTime(500);
    expect(run.engaged).toBe(false);
  });

  it.each([[0, .1], [99, 30], [NaN, 2], ["1", 2]])("given %s s, runs for %s s", (asked, taken) => {
    expect(clampAutoVergenceTimeout(asked)).toBe(taken);
  });

  it("by hand, never runs out, whether it started so or was taken over", () => {
    for (const takeOver of [false, true]) {
      const { run } = make();
      if (takeOver) run.startAutomatic(1);
      run.start();
      run.startAutomatic(2);
      vi.advanceTimersByTime(TIMEOUT_MS * 10);
      run.stopAutomatic();
      expect(run.engaged).toBe(true);
    }
  });

  it("automatic gives way at once to a scan on its way; by hand only stands", () => {
    const { run, is, took } = make();
    run.startAutomatic(1);
    is.yields = true;
    expect(took(run.sync)).toEqual(["held"]);
    run.byHand();
    expect(took(run.sync)).toEqual(["told"]);
    is.held = true;
    expect(took(run.sync)).toEqual(["held"]);
  });

  it("starts nothing without cameras, and says so", () => {
    const { run, telemetry, took } = make({ camera: false });
    expect(took(() => expect(run.start()).toBe(false))).toEqual([]);
    expect(telemetry.vergence_blocked?.kind).toBe("noCameras");
  });
});

describe("start and stop", () => {
  it("gives the lanes to the tracks once they are fed, and takes the reached pose back before they go", () => {
    const { run, state, pose, answers, took } = make();
    expect(took(() => run.start())).toEqual(["nodes on", "tracks on", "L follows its track", "R follows its track"]);
    answers({ panX: .01, verge: .5 });
    const before = pose.centerAngles();
    expect(took(run.stop)).toEqual([
      "verge = 0.5", "shift = 0", "both follows the pose", "untap", "tracks off", "nodes off",
    ]);
    expect([state.auto_vergence, pose.target.x]).toEqual([false, 10]);
    expect(pose.centerAngles()).toEqual(before);
    expect(took(run.stop)).toEqual([]);
  });

  it.each([
    ["declare", []], ["tap", ["nodes on"]], ["link", ["nodes on", "untap"]],
  ] as const)("a start that fails at %s lets go of what it built, and the next one runs", (step, built) => {
    const { run, is, state, pose, took } = make();
    is.fails = step;
    const asked = took(() => expect(() => run.start()).toThrow("no such node"));
    expect(asked.filter(call => call !== "told")).toEqual([...built, "tracks off", "nodes off"]);
    expect([run.engaged, run.looping, pose.tracked, state.auto_vergence]).toEqual([false, false, false, false]);
    is.fails = null;
    expect(run.start()).toBe(true);
  });

  it("the sliders' settings are written at the stop, not while the loop runs", () => {
    const { run, state, answers, took } = make();
    state.verge = .1;
    run.start();
    expect(took(() => answers({ verge: .5 }))).toEqual([]);
    expect(state.verge).toBe(.1);
    run.stop();
    expect(state.verge).toBe(.5);
  });
});

it("says the mirrors do not follow while the output is off, and for a moment after a pair found so", () => {
  const { run, is, telemetry, node, answers } = make();
  const status = (found = {}) => { answers({ verge: .5 }, undefined, found); return telemetry.vergence_status; };
  run.start();
  expect(status()).toBe("hunting");
  is.halted = true;
  expect(status()).toBe("hold: mirrors not following");
  is.halted = false;
  const { n } = node();
  expect(status({ verdict: "not following" })).toBe("hold: mirrors not following");
  expect([node().n, telemetry.vergence_dof.verge]).toEqual([n, .5]);
  expect(status({ settled: true })).toBe("hold: mirrors not following");
  vi.advanceTimersByTime(100);
  expect(status({ settled: true })).toBe("tracking");
});

it("stands on the pose a scan starts from until the scan is over, whatever its pairs say", () => {
  const { run, is, pose, telemetry, node, answers, took } = make();
  run.start();
  answers({ panX: .01, verge: .2 });
  run.stay();
  expect(node().dof).toMatchObject({ verge: .2 });
  is.held = true;
  expect(took(run.sync)).toEqual(["held"]);
  answers({ panX: .08, verge: .9 });
  expect([pose.dof.pan.x, pose.dof.verge, telemetry.vergence_status]).toEqual([.01, .2, "paused: scanning"]);
  is.held = false;
  expect(took(run.sync)).toEqual(["told"]);
});

it("a steer restarts it on the new target without the pan it had found", () => {
  const { run, pose, node, answers } = make();
  run.start();
  answers({ panX: .01, verge: .2 });
  pose.target = { x: 12, y: 8 };
  run.retarget();
  expect(node()).toMatchObject({ point: { x: 12, y: 8 }, dof: { panX: 0, panY: 0 } });
  expect(pose.dof.verge).toBe(.2);
});

it("shows where each eye matched, once per pair", () => {
  const { run, telemetry, answers } = make();
  const matched = (pairs: number, x: number) => answers({}, undefined, {
    pairs, target: { x: 100, y: 50 }, scores: { L: .9, R: .8 }, eyes: { L: { place: { x, y: 2 } }, R: { place: null } },
  });
  run.start();
  matched(1, 5);
  const places = { L: { x: 105, y: 52, score: .9 }, R: null };
  expect(telemetry.vergence_places).toEqual(places);
  matched(1, 7);
  expect(telemetry.vergence_places).toEqual(places);
  matched(2, 7);
  expect(telemetry.vergence_places.L.x).toBe(107);
  run.stop();
  expect(telemetry.vergence_places).toEqual({ L: null, R: null });
});

it("shows the pose it is held on, also when a later result than the last one shown reached it", () => {
  const { run, telemetry, answers } = make();
  run.start();
  answers({ verge: .5 });
  answers({ verge: .52 });
  expect(telemetry.vergence_dof.verge).toBe(.5);
  run.stay();
  expect(telemetry.vergence_dof).toEqual(run.flown());
  expect(telemetry.vergence_dof.verge).toBe(.52);
});

describe("a Verge while the loop runs", () => {
  it("restarts it there, and what it had found before the write is not taken", () => {
    const { run, pose, node, telemetry, answers } = make();
    run.start();
    answers({ verge: .5 });
    const { n } = node();
    expect(run.set({ verge: .8 })).toBe(true);
    expect(node()).toMatchObject({ n: n + 1, dof: { verge: .8 } });
    expect(telemetry.vergence_dof.verge).toBe(.8);
    answers({ verge: .5 }, n);
    expect(pose.dof.verge).toBe(.8);
    answers({ verge: .81 });
    expect(pose.dof.verge).toBe(.81);
    expect(run.set({ verge: .81 })).toBe(false);
  });

  it("under a pointer, is given again when the pointer lets go", () => {
    const { run, pose, node, answers } = make();
    run.start();
    run.holdDof(true);
    run.set({ verge: .3 });
    run.set({ verge: .4 });
    answers({ verge: .6 });
    expect(pose.dof.verge).toBe(.6);
    run.holdDof(false);
    expect([pose.dof.verge, node().dof.verge]).toEqual([.4, .4]);
    const { n } = node();
    run.holdDof(false);
    expect(node().n).toBe(n);
  });
});

it("states the verge and shift of where the eyes stand: at an edge not the sliders', whose values stay what a scan starts from", () => {
  const { run, pose, state, short } = make();
  Object.assign(state, { verge: 0.4, shift: 0.5 });
  pose.eyeTrim.L = { x: 0.01, y: 0 };
  expect(run.standing()).toEqual({ verge: 0.4, shift: 0.5 });
  short.L.y = 1e-9;
  expect(run.standing()).toEqual({ verge: expect.closeTo(0.4, 6), shift: expect.closeTo(0.5, 6) });
  // One eye stops 2 degrees low: half of it is shared as shift.
  short.L.y = 100 * 2 * Math.PI / 180;
  expect(run.standing().shift).toBeCloseTo(0.5 - 1, 6);
  short.L = { x: 5, y: 0 };
  expect(run.standing().verge).toBeLessThan(0.4);
  expect(run.flown()).toEqual({ verge: 0.4, shift: 0.5 });
});
