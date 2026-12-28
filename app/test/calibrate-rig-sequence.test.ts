// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What a calibration run does about the display, the platform, the mirror output and
// a stop, over reckoned detections. The solver only counts poses: rig-solve.test.ts.

import { describe, expect, it, vi } from "vitest";
import { ConnectorError } from "@lib/connector/types";
import type { RigSolver } from "@modules/calibrate-rig/capture-sequence";
import { FULL_STEP } from "@lib/rig-model";
import { captureHarness, facing, type HarnessOptions } from "./helpers/capture-harness";
import { ACCESSORY, reckon } from "./helpers/simulated-rig";

const counting = (): RigSolver => ({
  add: async () => null, close() {},
  solve: async () => ({ reading: { quantities: [], residual: 1 }, solution: { faults: [], slipped: [], holdout: {} } }) as never,
});
const harness = (options: Partial<HarnessOptions> = {}) =>
  captureHarness({ painter: reckon, solver: counting, platform: true, placements: [facing(1500), facing(3000), facing(3000, true)], ...options });
const phases = (runs: { phase: string }[]) => runs.map(r => r.phase).filter((p, i, all) => p !== all[i - 1]);

describe("a run with a platform", () => {
  it("visits every pose, asks for each placement and solves", async () => {
    const { sequence, sim, runs, lines } = harness();
    const result = await sequence.start({ side: 3 });
    expect(result).toMatchObject({ placements: 3, poses: 30, ended: null });
    expect(phases(runs)).toEqual(["showing", "capturing", "waiting", "showing", "capturing", "waiting", "showing", "capturing", "solving", "idle"]);
    expect(runs.filter(r => r.phase === "waiting").map(r => r.next)).toContain("turn_display");
    // A lead-in before each row and before the first pose again; home before and after.
    expect(sim.moves).toHaveLength(3 * (10 + 4 + 2));
    expect(sim.moves.filter(m => m === "0.0,0.0")).toHaveLength(6 + 3);
    for (const [i, move] of sim.moves.entries()) if (move !== "0.0,0.0" && move !== sim.moves[1]) {
      const [[pan, tilt], [last, row]] = [move, sim.moves[i - 1]!].map(m => m.split(",").map(Number)) as [[number, number], [number, number]];
      expect(row !== tilt || pan > last, `${sim.moves[i - 1]} -> ${move}`).toBe(true);
    }
    expect(lines.filter(l => l.kind === "pose").every(l => (l.platform as { homed: boolean }).homed)).toBe(true);
    expect(sim.closed).toBe(1);
    expect(lines.filter(l => l.role === "half")).toHaveLength(9);
    // Drawn for 3 m, then for where it stands.
    expect(lines.filter(l => l.kind === "target").map(l => Math.round((l.spec as { distanceMm: number }).distanceMm / 100))).toEqual([30, 15, 30, 30]);
  });

  it("draws a covered display again and loses nothing", async () => {
    const { sequence, sim } = harness({ before: ({ camera, index }, sim) => { if (camera === "L" && index === 40) sim.changeViewer({ overlay: true }); } });
    const result = await sequence.start({ placements: 1, side: 2 });
    expect(result).toMatchObject({ poses: 5, visits: expect.any(Number), skipped: { display_covered: 1 }, ended: null });
    expect(sim.viewer.overlay).toBe(false);
  });

  it("ends the placement when the display stays covered, and keeps its poses", async () => {
    const { sequence } = harness({ before: ({ camera, index }, sim) => { if (camera === "L" && index === 60) { sim.coverStuck = true; sim.changeViewer({ overlay: true }); } } });
    const result = await sequence.start({ placements: 1, side: 2 });
    expect(result.poses).toBeGreaterThan(0);
    expect(result.poses).toBeLessThan(5);
    expect(result).toMatchObject({ skipped: { display_covered: 2 }, ended: null });
  });

  it("takes a placement that gave no pose again, and says so", async () => {
    const { sequence, sim, runs } = harness({ before: ({ index }, sim) => { if (index === 0) { sim.coverStuck = true; sim.changeViewer({ overlay: true }); } } });
    const uncover = setInterval(() => { if (runs.at(-1)?.repeat) { sim.coverStuck = false; sim.changeViewer({ overlay: false }); } });
    const result = await sequence.start({ placements: 1, side: 2 }).finally(() => clearInterval(uncover));
    expect(result).toMatchObject({ placements: 1, poses: 5, ended: null });
    expect(runs.find(r => r.phase === "waiting")).toMatchObject({ repeat: true, placement: { index: 1 }, lastFault: { code: "display_covered" } });
    expect(runs.at(-1)!.repeat).toBe(false);
  });

  it("does not use frames of another revision", async () => {
    const { sequence } = harness({ before: ({ camera, index }, sim) => { if (camera === "C" && index === 30) sim.redraw(); } });
    const result = await sequence.start({ placements: 1, side: 2 });
    expect(result).toMatchObject({ poses: 5, ended: null });
    expect(Object.keys(result.skipped).every(code => ["wrong_revision", "target_changed"].includes(code))).toBe(true);
    expect(Object.values(result.skipped).reduce((a, b) => a + b)).toBe(1);
  });

  it.each([["in a mirror visit", "R", 50], ["in the exposure at a new placement", "C", 1]] as const)("waits when the output goes off %s, and takes the same step again on Continue", async (_, role, at) => {
    const before: HarnessOptions["before"] = ({ camera, index }, sim) => { if (camera === role && index === at) sim.halted = true; };
    const { sequence, sim, runs, lines } = harness({ before });
    const run = sequence.start({ placements: 1, side: 2 });
    await vi.waitFor(() => expect(runs.at(-1)).toMatchObject({ phase: "waiting", next: "resume_output" }), { timeout: 20_000 });
    const [{ pose, visit, placement }, sent, taken] = [runs.at(-1)!, sim.moves.length, lines.length];
    await new Promise(resolve => setTimeout(resolve, 100));
    expect([sim.moves.length, lines.length]).toEqual([sent, taken]);
    sequence.nextPlacement();
    await vi.waitFor(() => expect(runs.filter(r => r.phase !== "waiting").length).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(runs.at(-1)).toMatchObject({ phase: "waiting", next: "resume_output" });
    sim.halted = false;
    sequence.nextPlacement();
    expect(await run).toMatchObject({ poses: 5, skipped: {}, ended: null });
    expect(runs.find((r, i) => runs[i - 1]?.phase === "waiting" && r.phase !== "waiting")).toMatchObject({ next: null, pose, visit, placement });
    expect(lines.filter(l => l.kind === "pose").map(l => l.used)).toEqual([true, true, true, true, true]);
  });

  it("solves what it has when stopped, and gives the cameras back", async () => {
    const { sequence, sim } = harness({ before: ({ camera, index }) => { if (camera === "L" && index === 70) void sequence.stop(); } });
    const result = await sequence.start({ side: 3 });
    expect(result.ended).toEqual({ code: "stopped", message: "The run was stopped." });
    expect(result.poses).toBeGreaterThan(1);
    expect(sequence.solution).not.toBeNull();
    expect([sim.closed, sim.moves.at(-1), sequence.active]).toEqual([1, "stop", false]);
  });

  it("solves with where the motor steps put the platform, and refuses one that cannot move", async () => {
    const { sequence, sim, lines } = harness();
    await sequence.start({ placements: 1, side: 2 });
    const [asked, wide] = [lines.find(l => l.kind === "pose")!.asked, lines.find(l => l.role === "wide")!.command] as [{ tilt: number }, number[]];
    const off = Math.abs(wide[1]! * 180 / Math.PI - asked.tilt);
    expect(asked.tilt).toBeCloseTo(-8.4, 9);
    expect(off).toBeLessThan(0.0094);
    const platform = sim.fake.connectors.peers().find(p => p.peer === "platform")!;
    platform.list.find(c => c.name === "moveTo")!.unavailable = "Not homed";
    await expect(async () => sequence.start({ placements: 1 })).rejects.toMatchObject({ code: "unavailable", message: "platform: Not homed" });
  });

  it("ends with the platform's own fault", async () => {
    const { sequence } = harness({ before: (_, sim) => { if (sim.moves.length === 7) sim.platformFault = new ConnectorError("stall", "A motor stalled."); } });
    const result = await sequence.start({ side: 3 });
    expect(result.ended).toEqual({ code: "stall", message: "A motor stalled." });
    expect(result.poses).toBeGreaterThan(1);
  });
});

describe("a run that cannot start", () => {
  it("names a second run and a wrong argument", async () => {
    const { sequence } = harness({ platform: false });
    expect(() => sequence.start({ placements: 0 })).toThrow("placements");
    const first = sequence.start({ placements: 1 });
    expect(() => sequence.start()).toThrow(expect.objectContaining({ code: "busy" }));
    await first;
  });
});

describe("a platform with a datum and steps of its own", () => {
  it("gives the solver the step it reports", async () => {
    const steps: (number | undefined)[] = [], solver = vi.fn((terms: { fullStep?: number }) => { steps.push(terms.fullStep); return { add: async () => null, solve: async () => { throw new ConnectorError("stopped", ""); }, close() {} }; });
    await harness({ accessory: { ...ACCESSORY, perRev: 9_600 }, solver: solver as never }).sequence.start({ placements: 1, side: 2 }).catch(() => {});
    expect(steps).toEqual([expect.closeTo(2 * FULL_STEP, 12)]);
  });

  it("leaves out a pose when it cannot tell", async () => {
    const h = harness({ accessory: ACCESSORY }), { invoke } = h.sim.fake.connectors;
    let asked = 0;
    h.sim.fake.connectors.invoke = async (name: string, ...rest: never[]) => {
      if (name === "platform.describe" && ++asked === 4) throw new ConnectorError("timeout", "No answer.");
      return await invoke(name, ...rest) as never;
    };
    expect(await h.sequence.start({ placements: 1, side: 2 })).toMatchObject({ poses: 4, skipped: { timeout: 1 }, ended: null });
  });

  it("ends the run when another platform answers", async () => {
    const h = harness({ accessory: ACCESSORY });
    h.sim.settling = n => { if (n === 8) h.sim.accessory = { ...ACCESSORY, id: "1209:beef/Other" }; };
    const result = await h.sequence.start({ side: 3 });
    expect(result.ended).toEqual({ code: "platform_changed", message: "platform was 1209:beef/PTZ and is now 1209:beef/Other." });
    expect(result.poses).toBeGreaterThan(1);
    expect(h.lines[0]).toMatchObject({ kind: "run", accessory: { id: ACCESSORY.id, datum: { count: 1, at: 1_000 } }, fullStep: expect.closeTo(FULL_STEP, 12) });
  });

  it.each([["on the way to a pose", 5], ["on the way home before a placement", 0], ["on the way home after it", 8]])("yields to another driver %s until the operator continues", async (_, taken) => {
    const h = harness({ accessory: ACCESSORY });
    let driving = true, asked = 0;
    h.sim.settling = n => {
      if (n !== taken || !driving) return;
      asked++;
      throw new ConnectorError("superseded", "A newer move replaced this one.");
    };
    const run = h.sequence.start({ placements: 1, side: 2 });
    await vi.waitFor(() => expect(h.runs.at(-1)).toMatchObject({ phase: "waiting", next: "release_platform", lastFault: { code: "superseded" } }), { timeout: 20_000 });
    const { pose } = h.runs.at(-1)!;
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(asked).toBe(2);
    driving = false;
    h.sequence.nextPlacement();
    expect(await run).toMatchObject({ poses: 5, skipped: {}, ended: null });
    expect(h.runs.find((r, i) => h.runs[i - 1]?.next === "release_platform" && r.next === null)).toMatchObject({ phase: taken ? "capturing" : "showing", pose, lastFault: null });
  });

  it("ends a stopped run only once the platform stands still", async () => {
    const h = harness({ accessory: ACCESSORY });
    let still = false;
    h.sim.fake.leave("platform");
    h.sim.fake.join("platform", {
      moveTo: () => new Promise(() => {}), limits: () => ({ pan: [-15, 15], tilt: [-8, 8] }), describe: () => ({ id: "a" }),
      stop: () => new Promise<void>(resolve => setTimeout(() => { still = true; resolve(); }, 60)),
    });
    const run = h.sequence.start({ placements: 1 }).catch(error => error);
    await vi.waitFor(() => expect(h.runs.at(-1)!.platformId).toBe("a"));
    await h.sequence.stop();
    expect(still).toBe(true);
    expect(await run).toMatchObject({ code: "stopped" });
  });
});
