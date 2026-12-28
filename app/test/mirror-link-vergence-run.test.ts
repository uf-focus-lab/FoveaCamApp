// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Who owns the loop, how long it runs, and what a write or a stop does to the pose.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VergenceResult } from "core/Tracker";
import type { MotionSession } from "@orchestrator/motion-session";
import { mirrorLink } from "@modules/mirror-link/contract";
import { createPose } from "@modules/mirror-link/pose";
import { createVergenceRun, type VergenceRunDeps } from "@modules/mirror-link/vergence-run";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const TIMEOUT_MS = 2000;

/** Every call the loop makes, in order; `set` is what the node was last written. */
function make({ camera = true } = {}) {
  const calls: string[] = [];
  const state = structuredClone(mirrorLink.state) as any;
  Object.assign(state, { baseline: 200, auto_vergence_timeout_s: TIMEOUT_MS / 1000 });
  const telemetry: any = {};
  const undistort = { focal: { x: 1000, y: 1000 }, center: { x: 500, y: 500 } };
  const triple = camera ? {
    undistort, magnification: { L: 2, R: 2 }, zoomOverride: null,
    conv: { A2P: { C: ({ x, y }: { x: number; y: number }) => ({ x: x * 1000, y: y * 1000 }) } },
  } as any : null;
  const is = { held: false, yields: false };
  const motion = {
    lease: { setTrack() {} }, halted: false, aimable: true,
    follow: (eye: string, target: object) => { calls.push(`${eye} follows ${"track" in target ? "its track" : "the pose"}`); return true; },
  } as unknown as MotionSession;
  const s = {
    state, telemetry: (patch: object) => void Object.assign(telemetry, patch),
    setState: (key: string, value: unknown) => { state[key] = value; if (key !== "auto_vergence") calls.push(`${key} = ${value}`); },
  } as any;
  let set: any = null, answer: (r: VergenceResult) => void = () => {};
  const pose = createPose({
    s, triple: () => triple, motion: () => motion,
    engaged: () => run.engaged, looping: () => run.looping, scanning: () => false,
  });
  const run = createVergenceRun({
    s, pose, optics: () => triple,
    nodes: {
      declare() { const loop = run.declared(); calls.push(loop ? "nodes on" : "nodes off"); if (loop) set = loop.params.set; },
      tell: params => { set = params.set; calls.push(params.hold ? "held" : "told"); },
      strip() {}, scales() {},
      tap: read => { answer = read; return () => void calls.push("untap"); },
    },
    tracks: { link: () => void calls.push("tracks on"), drop: () => void calls.push("tracks off") },
    hold: () => is.held, yields: () => is.yields, halted: () => false,
    queue: op => void op(), moved: () => {},
  } satisfies VergenceRunDeps);
  run.sees({ wide: { width: 1000, height: 1000 }, fovea: { width: 500, height: 500 } });
  return {
    calls, state, telemetry, pose, run, is,
    node: () => set,
    /** The node's answer after write `n`, its last unless named, moved to `dof`. */
    answers: (dof: { panX?: number; verge?: number }, n = set.n) => answer({
      verdict: "stepped", settled: false, set: n, pairs: 0, repeating: false,
      dof: { panX: 0, panY: 0, verge: 0, v_shift: 0, ...dof },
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
    const { run, took } = make({ camera: false });
    expect(took(() => expect(run.start()).toBe(false))).toEqual([]);
    expect(run.blocked?.kind).toBe("noCameras");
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
