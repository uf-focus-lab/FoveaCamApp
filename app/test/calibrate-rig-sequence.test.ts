// The calibration run over a simulated rig: its rules with reckoned detections,
// and one whole platform-less run with rendered frames through the real detector.
// The full plan with rendered frames: rig-capture-soak.ts.

import { describe, expect, it, vi } from "vitest";
import { ConnectorError } from "@lib/connector/types";
import { capturePlan, poseGrid } from "@modules/calibrate-rig/capture-plan";
import { nextExposure } from "@modules/calibrate-rig/looks";
import { captureHarness, facing, recovered, type HarnessOptions } from "./helpers/capture-harness";
import { LOST_STEP, paint, reckon } from "./helpers/simulated-rig";

const harness = (options: Partial<HarnessOptions> = {}) =>
  captureHarness({ painter: reckon, platform: true, placements: [facing(1500), facing(3000), facing(3000, true)], ...options });
const phases = (runs: { phase: string }[]) => runs.map(r => r.phase).filter((p, i, all) => p !== all[i - 1]);

describe("the plan", () => {
  it("walks full motor steps within the platform's limits and ends where it began", () => {
    const grid = poseGrid({ pan: [-45, 5], tilt: [-30, 30] }, 7);
    expect(grid.at(-1)).toEqual(grid[0]);
    for (const { pan, tilt } of grid) {
      expect(Math.abs(pan / 1.2 - Math.round(pan / 1.2))).toBeLessThan(1e-9);
      expect(pan).toBeLessThanOrEqual(5);
      expect(Math.abs(tilt)).toBeLessThanOrEqual(8.41);
    }
    expect(poseGrid(null, 7)).toHaveLength(50);
  });

  it("asks the operator for what each placement needs", () => {
    expect(capturePlan({ platform: true, limits: null, placements: 3 }).map(p => [p.before, p.poses.length, p.bloom])).toEqual([[null, 50, [0, 24, 49]], ["move_display", 50, []], ["turn_display", 10, []]]);
    expect(capturePlan({ platform: false, limits: null, placements: 2 }).map(p => [p.before, p.poses.length, p.bloom])).toEqual([[null, 1, [0]], ["tilt_display", 1, []]]);
  });
});

describe("the exposure", () => {
  const seen = (peak: number, fault: null | "overexposed" = null) => ({ fault, dots: { ids: new Int32Array(1), xy: new Float64Array(2), shift: new Float64Array(2), sigma: new Float32Array(1), peak: new Float32Array([peak]) } });
  const none = { fault: "no_target" as const, dots: { ids: new Int32Array(), xy: new Float64Array(), shift: new Float64Array(), sigma: new Float32Array(), peak: new Float32Array() } };
  const gain = { min: 0, max: 24 };

  it("prefers time over gain, in even refreshes", () => {
    expect(nextExposure({ refreshes: 2, gainDb: 0 }, seen(0.65), gain)).toBe("keep");
    expect(nextExposure({ refreshes: 2, gainDb: 0 }, seen(0.2), gain)).toEqual({ refreshes: 6, gainDb: expect.closeTo(0.7, 0) });
    expect(nextExposure({ refreshes: 6, gainDb: 24 }, none, gain)).toBe("keep");
  });

  it("tells when only the display can make it darker", () => {
    expect(nextExposure({ refreshes: 6, gainDb: 0 }, seen(1, "overexposed"), gain)).toEqual({ refreshes: 2, gainDb: expect.closeTo(1.6, 1) });
    expect(nextExposure({ refreshes: 2, gainDb: 0 }, seen(1, "overexposed"), gain)).toBe("too_bright");
  });
});

describe("a run with a platform", () => {
  it("visits every pose, asks for each placement and solves", async () => {
    const { sequence, sim, runs, lines, x } = harness();
    const result = await sequence.start({ side: 3 });
    expect(result).toMatchObject({ placements: 3, poses: 30, ended: null, faults: [] });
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
    for (const q of recovered(result.reading, x)) if (q.verdict === "pinned") expect(Math.abs(q.error), q.name).toBeLessThan(6 * q.sigma);
    expect(runs.at(-1)!.preview).not.toBeNull();
    expect(runs.at(-1)!.coverage!.poses).toBe(30);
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

  it("names a step the platform lost", async () => {
    const { sequence } = harness({ before: (_, sim) => { if (sim.moves.length === 9) sim.lost = LOST_STEP; } });
    const result = await sequence.start({ placements: 1, side: 4 });
    expect(result.ended).toBeNull();
    expect(result.faults).toContain("platform_slip");
    expect(result.slipped.length).toBeGreaterThan(0);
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

describe("a run without a platform", () => {
  it("finds the eyes and the lens centre from one rendered placement", async () => {
    const { sequence, x } = harness({ platform: false, painter: paint });
    const result = await sequence.start({ placements: 1 });
    expect(result).toMatchObject({ placements: 1, poses: 1, visits: 10, skipped: {}, ended: null, faults: ["no_platform", "single_depth"] });
    const found = Object.fromEntries(recovered(result.reading, x).map(q => [q.name, q]));
    for (const name of ["wide.cx", "wide.cy", "wide.k1", "L.x", "L.y", "R.x", "R.y", "baseline"]) {
      expect(found[name]!.verdict, name).toBe("pinned");
      expect(Math.abs(found[name]!.error), name).toBeLessThan(5 * found[name]!.sigma);
    }
    expect(found["wide.f"]!.verdict).toBe("unobservable");
  });
});
