// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { patternReadouts, patternReason } from "@modules/calibrate-dynamics/pattern-readouts";
import { describe, expect, it, vi } from "vitest";
import type { MirrorRecord } from "core/Motion";
import { calibrateDynamics } from "@modules/calibrate-dynamics/contract";
import { PATTERN_MIN_DOTS, type StepId } from "@modules/calibrate-dynamics/procedure";
import type { LiveSettings, VoltagePair } from "@modules/calibrate-dynamics/study";
import type { ResourceSessionDefinition } from "@orchestrator/resource-session";
import type { TelemetryOf } from "@lib/orchestrator/protocol";

vi.mock("@orchestrator/store-hub", () => ({ read: async () => null, update: async () => {} }));
vi.mock("@orchestrator/resource-session", () => ({
  defineResourceSession: (_name: string, _contract: unknown, build: Function) => build,
}));
// The "hardware" here is the simulator too, so saving runs as it would on a rig.
const simRigs = vi.hoisted(() => ({ options: {} as Record<string, unknown>, opened: [] as unknown[] }));
vi.mock("@modules/calibrate-dynamics/hardware-rig", async () => {
  const { openSimRig } = await import("@modules/calibrate-dynamics/sim-rig");
  return { openHardwareRig: async (s: LiveSettings) => {
    const rig = await openSimRig(s, { fault: s.simFault, width: 256, height: 192, ...simRigs.options });
    simRigs.opened.push(rig);
    return rig;
  } };
});
const saved = vi.hoisted(() => [] as unknown[]);
vi.mock("@orchestrator/controller-calibration", () => ({
  saveToController: async (records: unknown[]) => { saved.push(...records); return "saved"; },
}));

import calibrateDynamicsSession from "@modules/calibrate-dynamics/session";
import { openSimRig, type SimOptions } from "@modules/calibrate-dynamics/sim-rig";
import type { Rig } from "@modules/calibrate-dynamics/rig";
import { inlineFrameWork, liveFrameBuffers } from "@modules/calibrate-dynamics/frame-work";
import { setFlagsFromString } from "node:v8";
import { writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createFrameWorkers } from "@modules/calibrate-dynamics/frame-workers";
import { buildFrameWorker } from "./mirror-dynamics-frame-worker-build";

const base: LiveSettings = { source: "rig", study: "quick", eye: "L", autoAlign: true, hz: 1000, dutyPct: 1,
  thresholdPct: 12, amplitudeV: 0.5, gainDb: 0 };

function harness(settings: Partial<LiveSettings> = {}, sim: SimOptions = {}, frameWork: typeof inlineFrameWork = inlineFrameWork) {
  const state = { ...calibrateDynamics.telemetry };
  const frames = new Set<string>();
  const cleanups: Array<() => Promise<void>> = [];
  const fake = {
    resetTelemetry() { Object.assign(state, calibrateDynamics.telemetry); },
    telemetry(patch: Partial<TelemetryOf<typeof calibrateDynamics>>) { Object.assign(state, patch); },
    frame(name: string) { frames.add(name); },
  };
  simRigs.options = sim;
  simRigs.opened.length = 0;
  const rigs = simRigs.opened as (Rig & { holds: VoltagePair[] })[];
  const make = calibrateDynamicsSession(s => openSimRig(s, { fault: s.simFault, width: 256, height: 192, ...sim }),
    frameWork) as
    unknown as (session: typeof fake) => ResourceSessionDefinition<typeof calibrateDynamics>;
  const def = make(fake);
  def.activate({ defer: cb => cleanups.push(async () => { await cb(); }) } as Parameters<typeof def.activate>[0], {} as never);
  def.commands.prepare({ ...base, ...settings }, {} as never);
  const until = (step: StepId, state2: "passed" | "failed") =>
    vi.waitFor(() => expect(state.steps[step], JSON.stringify({ steps: state.steps, message: state.message,
      pattern: state.pattern && Object.values(state.pattern.eyes).map(v => [v?.verdict, v?.unresolved, v?.sweep, v?.matched, v?.expected]),
      axes: state.axes && Object.values(state.axes.eyes).map(v => v?.verdict),
      aim: state.aim && { search: state.aim.search, pose: state.aim.pose, L: state.aim.views.L?.rejection, C: state.aim.views.C?.rejection } })).toBe(state2), { timeout: 120_000, interval: 20 });
  const command = <K extends "advance" | "retry" | "rerun" | "stop" | "save" | "choose">(name: K, arg?: unknown) =>
    (def.commands[name] as (a: unknown, c: never) => unknown)(arg, {} as never);
  return { state, frames, def, until, command, rigs, dispose: async () => { for (const cb of cleanups.reverse()) await cb(); } };
}

/** The rig's dot: half its light within 7 px, a tenth past 40 px. */
const RIG_PSF = { psf: [{ sigmaPx: 2.6, share: 0.5 }, { sigmaPx: 6, share: 0.3 }, { sigmaPx: 16, share: 0.2 }], brightness: 14 };

describe("Mirror Dynamics gated procedure on the simulated rig", () => {
  it("passes all six steps, unlocking each only after the previous passed, and saves after Verify", async () => {
    const h = harness();
    try {
      await h.until("aim", "passed");
      expect(h.state.aim?.views.L?.inside).toBe(true);
      expect(h.state.aim?.views.C?.spot).toBeTruthy();
      expect(h.state.steps.pattern).toBe("locked");
      expect(() => h.command("rerun", { eye: "L", block: 0 })).toThrow();
      h.command("advance");
      await h.until("pattern", "passed");
      const pattern = h.state.pattern!.eyes.L!;
      expect(pattern.verdict).toBe("ok");
      expect(pattern.matched).toBe(pattern.expected);
      expect(pattern.expected).toBeGreaterThanOrEqual(PATTERN_MIN_DOTS);
      expect(pattern.sweep!.amplitudeV).toBeLessThanOrEqual(10);
      expect(Math.abs(h.state.pattern!.clockHz! / 1000 - 1)).toBeLessThan(0.002);
      expect(h.frames).toContain("patternL");
      h.command("advance");
      await h.until("axes", "passed");
      const axes = h.state.axes!.eyes.L!;
      expect(axes.verdict).toBe("ok");
      expect(axes.pxPerV.x!.x).toBeCloseTo(110, -1);
      expect(axes.angleDeg).toBeGreaterThan(80);
      h.command("advance");
      await h.until("scan", "passed");
      expect(h.state.cells).toHaveLength(6);
      expect(h.state.cells.every(c => c.state === "good")).toBe(true);
      expect(h.state.tones.filter(t => t.eye === "L" && t.h)).toHaveLength(6);
      h.command("advance");
      await h.until("fit", "passed");
      expect(h.state.result?.records.L?.refined).toBeTruthy();
      await expect(h.def.commands.save({ eyes: ["L"] }, {} as never)).rejects.toThrow(/Verify/);
      h.command("advance");
      await h.until("verify", "passed");
      const verify = h.state.verify!.eyes.L!;
      expect(verify.after).toHaveLength(3);
      expect(verify.spreadPct!).toBeLessThan(5);
      expect(verify.beforeSpreadPct!).toBeGreaterThan(15);
      expect(h.state.phase).toBe("running");
      expect(h.state.flown?.L).toBeTruthy();
      await h.def.commands.save({ eyes: ["L"] }, {} as never);
      expect(h.state.phase).toBe("idle");
      expect(h.state.saved?.provisional).toBe(false);
      expect(saved).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  });

  it("sends Verify back to pending on a changed Keep or Replace, and saves only the set Verify flew", async () => {
    const stored = { x: { resonanceHz: { value: 400, min: 396, max: 404 }, q: { value: 20, min: 18, max: 22 },
      gainRadPerVolt: { value: 0.002, min: 0.0019, max: 0.0021 }, delayUs: { value: 50, min: 40, max: 60 }, tiltLimitRad: 0.1 },
    y: { resonanceHz: { value: 318, min: 300, max: 340 }, q: { value: 20, min: 18, max: 22 },
      gainRadPerVolt: { value: 0.002, min: 0.0019, max: 0.0021 }, delayUs: { value: 50, min: 40, max: 60 }, tiltLimitRad: 0.1 },
    filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0] }, voltageLimit: 170, slewVoltsPerMs: 100 } as unknown as MirrorRecord;
    const h = harness({ study: "response" }, { stored: { L: stored } });
    saved.length = 0;
    try {
      for (const step of ["aim", "pattern", "axes", "scan"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("fit", "passed");
      expect(h.state.result?.records.L?.axes?.x.verdict).toBe("conflicts");
      h.command("choose", { eye: "L", axis: "x", choice: "replace" });
      h.command("advance");
      await h.until("verify", "passed");
      const flownX = h.state.flown!.L!.x.resonanceHz;
      expect(typeof flownX === "number" ? flownX : flownX.value).toBeLessThan(360);
      h.command("choose", { eye: "L", axis: "x", choice: "keep" });
      expect(h.state.steps.verify).toBe("active");
      await expect(h.def.commands.save({ eyes: ["L"] }, {} as never)).rejects.toThrow(/Verify/);
      h.command("choose", { eye: "L", axis: "x", choice: "replace" });
      expect(h.state.steps.verify).toBe("passed");
      h.command("choose", { eye: "L", axis: "x", choice: "keep" });
      h.command("retry");
      await h.until("verify", "passed");
      expect(h.state.flown!.L!.x).toEqual(stored.x);
      await h.def.commands.save({ eyes: ["L"] }, {} as never);
      expect(saved).toHaveLength(1);
      expect((saved[0] as { record: MirrorRecord }).record.x).toEqual(stored.x);
    } finally {
      await h.dispose();
    }
  }, 600_000);

  it("never saves a simulated run", async () => {
    const h = harness({ source: "sim" });
    try {
      for (const step of ["aim", "pattern", "axes", "scan"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("fit", "passed");
      await expect(h.def.commands.save({ eyes: ["L"], provisional: true }, {} as never)).rejects.toThrow(/simulated/);
      expect(h.state.saved).toBeNull();
    } finally {
      await h.dispose();
    }
  });

  it("fails Aim on a reflection that puts a second spot in the fovea and keeps Pattern locked", async () => {
    const h = harness({ simFault: "aim" });
    try {
      await h.until("aim", "failed");
      expect(h.state.aim?.views.L?.rejection).toBe("multiple");
      expect(() => h.command("advance")).toThrow();
      expect(h.state.steps.pattern).toBe("locked");
    } finally {
      await h.dispose();
    }
  });

  it("fails Pattern off the comb when the LED runs slow", async () => {
    const h = harness({ simFault: "pattern" });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "failed");
      const view = h.state.pattern!.eyes.L!;
      expect(view.verdict).toBe("off-comb");
      expect(view.measuredHz).toBeNull();
      expect(Math.abs(view.smearHz! / 850 - 1)).toBeLessThan(0.02);
      expect(() => h.command("advance")).toThrow();
    } finally {
      await h.dispose();
    }
  });

  it("keeps Next pressed while Aim passes until a flickering view reads passed again", async () => {
    const h = harness({}, { flicker: 8 });
    try {

      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
    } finally {
      await h.dispose();
    }
  });

  it("reads the dot pitch within 0.5% when the real swing falls short of the model and the dot is skewed", async () => {
    const h = harness({ eye: "both" }, { swingGain: { L: 1.005, R: 0.987 }, psfSkew: { R: 1.5 } });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      // The pitch is the subject: a skewed sub-pixel dot may read its length as long.
      await vi.waitFor(() => expect(["passed", "failed"]).toContain(h.state.steps.pattern), { timeout: 30_000 });
      for (const eye of ["L", "R"] as const) {
        const view = h.state.pattern!.eyes[eye]!;
        expect(Math.abs(view.smearHz! / 1000 - 1)).toBeLessThan(0.005);
      }
    } finally {
      await h.dispose();
    }
  });

  it("reads the dot pitch within 0.3% when the real mirror swings 3% less than the model it is planned on", async () => {
    const h = harness({ eye: "both" }, { swingGain: { L: 0.97, R: 0.97 }, width: 1100, height: 360, ...RIG_PSF });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
      for (const eye of ["L", "R"] as const) {
        const view = h.state.pattern!.eyes[eye]!;
        expect(view.sweepGain!.measured! / view.sweepGain!.model).toBeCloseTo(0.97, 2);
        expect(view.swingCheck!.method).toBe("pulses");
        expect(Math.abs(view.smearHz! / 1000 - 1)).toBeLessThan(0.003);
      }
    } finally {
      await h.dispose();
    }
  });

  it("reads the dot pitch within 0.3% on a sensor that compresses near full well", async () => {
    const h = harness({ eye: "both" }, { width: 1100, height: 360, ...RIG_PSF, brightness: 20, knee: { at: 0.7, slope: 0.3 } });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
      for (const eye of ["L", "R"] as const) {
        const view = h.state.pattern!.eyes[eye]!;
        expect(view.swingCheck!.peakPct!).toBeLessThanOrEqual(60);
        expect(Math.abs(view.smearHz! / 1000 - 1)).toBeLessThan(0.003);
      }
    } finally {
      await h.dispose();
    }
  });

  it("reads the dot pitch within 0.5% when the swing's shutter closes before its whole periods", async () => {
    const h = harness({ eye: "both" }, { longShutterTrimUs: 7000 });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
      for (const eye of ["L", "R"] as const) {
        const view = h.state.pattern!.eyes[eye]!;
        // Its path's variance is off a steady swing's by over 1%: uncorrected, the pitch would read off.
        expect(Math.abs(view.swingCheck!.periods - Math.round(view.swingCheck!.periods))).toBeGreaterThan(0.1);
        expect(Math.abs(view.swingCheck!.pathShare! - 1)).toBeGreaterThan(0.01);
        expect(Math.abs(view.smearHz! / 1000 - 1)).toBeLessThan(0.005);
        expect(Math.abs(view.swingCheck!.dotsRatio! - 1)).toBeLessThan(0.005);
      }
    } finally {
      await h.dispose();
    }
  });

  it("splits a slow ring that clips at the least gain over one period into arcs", async () => {
    const h = harness({}, { brightness: 2.5 });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
      h.command("advance");
      await h.until("axes", "passed");
      h.command("advance");
      await h.until("scan", "passed");
      expect(h.state.ringLevels.some(level => level.arcs > 1 && !level.clipped && level.measured > 0)).toBe(true);
      expect(h.state.cells.every(cell => cell.state === "good")).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  it("fails Pattern early, naming the duty window, when the slow rings would clip at any gain", async () => {
    const h = harness({}, { brightness: 8 });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "failed");
      const view = h.state.pattern!.eyes.L!;
      expect(view.verdict).toBe("too-bright");
      expect(view.dutyWindow!.max).toBeLessThan(1);
    } finally {
      await h.dispose();
    }
  });

  it("fails Axes when the drive amplitude leaves the frame and states the amplitude that fits", async () => {
    const h = harness({ simFault: "axes" });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
      h.command("advance");
      await h.until("axes", "failed");
      const view = h.state.axes!.eyes.L!;
      expect(view.verdict).toBe("outside");
      expect(view.fitsAmplitudeV!).toBeGreaterThan(0);
      expect(view.fitsAmplitudeV!).toBeLessThan(0.5);
    } finally {
      await h.dispose();
    }
  });

  it("rejects a saturated scan cell and passes after rerunning it alone", async () => {
    const h = harness({ simFault: "scan" });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
      h.command("advance");
      await h.until("axes", "passed");
      h.command("advance");
      await h.until("scan", "failed");
      const rejected = h.state.cells.filter(c => c.state === "rejected");
      expect(rejected).toEqual([expect.objectContaining({ eye: "L", block: 0, reason: "saturated" })]);
      h.command("rerun", { eye: "L", block: 0 });
      await h.until("scan", "passed");
    } finally {
      await h.dispose();
    }
  });

  it("measures a block whose still-dot frames are lost with another block's still dot, never failing it for rings", async () => {
    const h = harness({}, { restLossFromBlock: 2 });
    try {
      for (const step of ["aim", "pattern", "axes"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("scan", "passed");
      expect(h.state.cells.every(cell => cell.state === "good")).toBe(true);
      expect(h.state.cells.filter(c => c.block >= 2).every(c => c.rings > 0 || c.ringUnresolved)).toBe(true);
    } finally {
      await h.dispose();
    }
  });

  it("locks the pulse clock and fits every Scan block when dark frames hold a dim blob far from the LED", async () => {
    const h = harness({}, { darkStray: true, width: 640, height: 480 });
    try {
      for (const step of ["aim", "pattern", "axes", "scan"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      expect(Math.abs(h.state.pattern!.clockHz! / 1000 - 1)).toBeLessThan(0.002);
      await vi.waitFor(() => expect(["passed", "failed"]).toContain(h.state.steps.fit), { timeout: 30_000 });
      expect(h.state.result?.issues ?? []).toEqual([]);
      expect(h.state.steps.fit).toBe("passed");
    } finally {
      await h.dispose();
    }
  });

  it("Response study: the resonance ladder recovers the plant's f₀ within 0.2 % and Q within 5 %, and Fit takes them", async () => {
    const h = harness({ study: "response" });
    try {
      for (const step of ["aim", "pattern", "axes", "scan"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      const plant = { x: { f0: 320, q: 29 }, y: { f0: 318, q: 28 } };
      for (const axis of ["x", "y"] as const) {
        const ladder = h.state.resonance.find(l => l.eye === "L" && l.axis === axis)!;
        expect(ladder.issue).toBeNull();
        expect(ladder.tones.filter(t => t.state === "ok").length).toBeGreaterThanOrEqual(20);
        expect(Math.abs(ladder.fit!.resonanceHz.value / plant[axis].f0 - 1)).toBeLessThan(0.002);
        expect(Math.abs(ladder.fit!.q.value / plant[axis].q - 1)).toBeLessThan(0.05);
        expect(ladder.fit!.resonanceHz.min).toBeLessThanOrEqual(plant[axis].f0);
        expect(ladder.fit!.resonanceHz.max).toBeGreaterThanOrEqual(plant[axis].f0);
      }
      expect(h.frames).toContain("resLx1");
      await h.until("fit", "passed");
      const channel = h.state.result!.channels.find(c => c.eye === "L" && c.axis === "x")!;
      expect(Math.abs(channel.resonanceHz.value / 320 - 1)).toBeLessThan(0.002);
      expect(channel.delayUs.max! - channel.delayUs.min!).toBeGreaterThanOrEqual(30);
    } finally {
      await h.dispose();
    }
  }, 600_000);

  it("keeps the session's loop free through every step, the ladder included: no turn over 50 ms with the frame workers", async () => {
    const file = await buildFrameWorker();
    const h = harness({ study: "response" }, {}, views => createFrameWorkers(views, file));
    // The thread's own processor time: what the machine gives to others is no stall of the session.
    const spentMs = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1e3; };
    let worst = 0, worstAt = "", last = spentMs();
    const probe = setInterval(() => {
      const now = spentMs(), spent = now - last;
      if (spent > worst) { worst = spent; worstAt = `${h.state.step} ${h.state.resonance.flatMap(l => l.tones).length} tones`; }
      last = now;
    }, 5);
    try {
      for (const step of ["aim", "pattern", "axes", "scan", "fit"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("verify", "passed");
      expect(h.state.resonance.every(l => l.fit && !l.fit.failed)).toBe(true);
      expect(worst, worstAt).toBeLessThan(50);
      expect(h.state.threadLoad?.workersPct).toHaveLength(2);
      expect(h.state.threadLoad!.mainPct).toBeGreaterThanOrEqual(0);
    } finally {
      clearInterval(probe);
      await h.dispose();
    }
  }, 600_000);

  it("marks ladder tones the planner refuses, after one retry at 0.8 of the amplitude", async () => {
    const h = harness({ study: "response" }, { accelCapVPerMs2: 4.5 });
    try {
      for (const step of ["aim", "pattern", "axes"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await vi.waitFor(() => expect(h.state.resonance.find(l => l.axis === "y")?.tones.length).toBeGreaterThan(0), { timeout: 90_000 });
      const tones = h.state.resonance.find(l => l.eye === "L" && l.axis === "x")!.tones;
      // 0.9 × 6.4 V/ms² and its 0.8 retry both pass a 4.5 cap only where the 2 V cap binds.
      const refused = tones.filter(t => t.state === "refused");
      expect(refused.length).toBeGreaterThan(0);
      for (const t of refused) expect(t.amplitudePx).toBeNull();
      expect(tones.filter(t => t.state === "ok").every(t => t.ampV * (2 * Math.PI * t.hz / 1e3) ** 2 <= 4.5)).toBe(true);
    } finally {
      await h.dispose();
    }
  }, 600_000);

  it("fails Pattern when the swing goes unread, the pitch readout saying why", async () => {
    const h = harness({}, { swingLoss: true });
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "failed");
      const view = h.state.pattern!.eyes.L!;
      expect(view).toMatchObject({ verdict: "no-pitch", smearHz: null });
      expect(patternReason(view)).toBe("Dot pitch not measured · No swing exposure arrived");
      const shown = patternReadouts(view, 1000, base.dutyPct ?? 1, h.state.pattern!.clockHz);
      expect(shown.pitch).toMatchObject({ text: "—", failed: true });
      expect(shown.pitch.title).toMatch(/not measured · No swing exposure arrived/);
      expect(shown.clock.failed).toBe(false);
    } finally {
      await h.dispose();
    }
  });

  it("keeps a failed ladder's axis as stored and lets the other axes on to Verify and Save", async () => {
    const stored = { x: { resonanceHz: { value: 320, min: 319.5, max: 320.5 }, q: { value: 29, min: 28, max: 30 },
      gainRadPerVolt: { value: 0.004, min: 0.0039, max: 0.0041 }, delayUs: { value: 60, min: 40, max: 80 }, tiltLimitRad: 0.1 },
    y: { resonanceHz: { value: 318, min: 317.5, max: 318.5 }, q: { value: 28, min: 27, max: 29 },
      gainRadPerVolt: { value: 0.004, min: 0.0039, max: 0.0041 }, delayUs: { value: 70, min: 50, max: 90 }, tiltLimitRad: 0.1 },
    filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0] }, voltageLimit: 170, slewVoltsPerMs: 100 } as unknown as MirrorRecord;
    const h = harness({ study: "response" }, { stored: { L: stored }, ladderMisfit: { eye: "L", axis: "y" } });
    try {
      for (const step of ["aim", "pattern", "axes", "scan"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("fit", "passed");
      const ladder = h.state.resonance.find(l => l.eye === "L" && l.axis === "y")!;
      expect(ladder.fit?.failed ?? ladder.issue).toBeTruthy();
      const records = h.state.result!.records.L!;
      expect(records.axes?.y).toMatchObject({ verdict: "failed" });
      expect(records.measured!.y).toEqual(stored.y);
      expect(h.state.result!.issues[0]).toMatch(/^L Y · Ladder failed/);
      if (process.env.UPDATE_FIXTURES) writeFileSync(new URL("./fixtures/mirror-dynamics-failed-ladder.json", import.meta.url),
        JSON.stringify({ result: { status: h.state.result!.status, issues: h.state.result!.issues, records: h.state.result!.records,
          settings: h.state.result!.settings }, resonance: h.state.resonance, stored: h.state.stored, choices: h.state.choices }));
      for (const axis of ["x", "y"] as const) if (records.axes![axis].verdict === "conflicts") h.command("choose", { eye: "L", axis, choice: "replace" });
      h.command("advance");
      await h.until("verify", "passed");
      expect(h.state.flown!.L!.y).toEqual(JSON.parse(JSON.stringify(stored.y)));
    } finally {
      await h.dispose();
    }
  }, 600_000);

  it("keeps no frame buffers or heap from one Frequency-response run into the next, frame workers included", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const settle = async () => {
      for (let i = 0; i < 4; i++) { gc(); await new Promise(resolve => setTimeout(resolve, 20)); }
      return { buffers: liveFrameBuffers(), heap: process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers };
    };
    // The frame workers: frames cross to them in pooled shared buffers.
    const file = await buildFrameWorker();
    const h = harness({ study: "response" }, {}, views => createFrameWorkers(views, file));
    const run = async () => {
      for (const step of ["aim", "pattern", "axes", "scan", "fit"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("verify", "passed");
      await h.command("stop");
      await vi.waitFor(() => expect(h.state.phase).toBe("idle"), { timeout: 5_000 });
    };
    try {
      await run();
      const first = await settle();
      for (let i = 0; i < 2; i++) {
        h.def.commands.prepare({ ...base, study: "response" }, {} as never);
        await run();
      }
      const third = await settle();
      expect(third.buffers).toBeLessThanOrEqual(first.buffers);
      expect(third.heap - first.heap).toBeLessThan(8e6);
    } finally {
      await h.dispose();
    }
  }, 600_000);

  it("ends the run the moment the controller cuts the mirrors: while Aim steers and while the operator decides", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const aim = harness();
      try {
        await aim.until("aim", "passed");
        (aim.rigs[0] as unknown as { cutNow(r: string): void }).cutNow("watchdog");
        await aim.until("aim", "failed");
        await vi.waitFor(() => expect(aim.state.phase).toBe("idle"), { timeout: 5_000 });
        // Aim's last picture stays for the window to show muted.
        expect(aim.state).toMatchObject({ cut: "watchdog", busy: false });
        expect(aim.state.aim).not.toBeNull();
        expect(aim.state.message).toMatch(/watchdog/);
      } finally {
        await aim.dispose();
      }
      const waiting = harness();
      try {
        await waiting.until("aim", "passed");
        waiting.command("advance");
        await waiting.until("pattern", "passed");
        (waiting.rigs[0] as unknown as { cutNow(r: string): void }).cutNow("lease");
        await vi.waitFor(() => expect(waiting.state.phase).toBe("idle"), { timeout: 5_000 });
        expect(waiting.state).toMatchObject({ cut: "lease", busy: false });
        expect(waiting.state.message).toMatch(/host stalled/);
      } finally {
        await waiting.dispose();
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("fails Fit without a gain source, then fails Verify when the planner ignores the record", async () => {
    const fit = harness({ simFault: "fit" });
    try {
      for (const step of ["aim", "pattern", "axes", "scan"] as const) {
        await fit.until(step, "passed");
        fit.command("advance");
      }
      await fit.until("fit", "failed");
      expect(fit.state.result?.issues.join()).toMatch(/gain/);
      // A failed Fit offers nothing to keep or replace.
      expect(fit.state.result?.status).toBe("rejected");
      for (const records of Object.values(fit.state.result!.records)) expect(records).toMatchObject({ axes: null, refined: null });
    } finally {
      await fit.dispose();
    }
    const verify = harness({ simFault: "verify" });
    try {
      for (const step of ["aim", "pattern", "axes", "scan", "fit"] as const) {
        await verify.until(step, "passed");
        verify.command("advance");
      }
      await verify.until("verify", "failed");
      expect(verify.state.verify!.eyes.L!.verdict).toBe("spread");
      expect(verify.state.phase).toBe("running");
      await expect(verify.def.commands.save({ eyes: ["L"] }, {} as never)).rejects.toThrow(/Verify/);
      await verify.def.commands.save({ eyes: ["L"], provisional: true }, {} as never);
      expect(verify.state.saved?.provisional).toBe(true);
    } finally {
      await verify.dispose();
    }
  }, 600_000);

  it("names the wide verdict and marks every flashing candidate", async () => {
    for (const [wideLeds, rejection, count] of [[0, "none", 0], [2, "multiple", 2]] as const) {
      const h = harness({}, { wideLeds });
      try {
        await h.until("aim", "failed");
        const wide = h.state.aim!.views.C!;
        expect(wide.rejection).toBe(rejection);
        expect(wide.candidates).toHaveLength(count);
        expect(h.state.aim!.wideDetail).toMatch(/peak change/);
        expect(h.state.message ?? "").not.toMatch(/peak change/);
        expect(h.state.aim!.pose).toEqual({ left: { x: 0, y: 0 }, right: { x: 0, y: 0 } });
      } finally {
        await h.dispose();
      }
    }
  });

  it("runs with the aim limit it was started with, shows it and never commands past it", async () => {
    const settings = { aimLimitV: 5 };
    const h = harness(settings, { led: { L: { x: 7, y: 0.5 } } });
    settings.aimLimitV = 20;
    try {
      await h.until("aim", "failed");
      expect(h.state.settings!.aimLimitV).toBe(5);
      expect(h.state.aim!.limitV).toBe(5);
      expect(h.state.aim!.search).toBe("outside-limit");
      const rig = h.rigs.at(-1)!;
      expect(rig.envelopeV).toBe(5);
      for (const pose of rig.holds) expect(Math.max(Math.abs(pose.left.x), Math.abs(pose.left.y))).toBeLessThanOrEqual(5);
      h.command("retry");
      await vi.waitFor(() => expect(h.state.aim!.search).toBe("outside-limit"), { timeout: 20_000 });
      for (const pose of rig.holds) expect(Math.max(Math.abs(pose.left.x), Math.abs(pose.left.y))).toBeLessThanOrEqual(5);
    } finally {
      await h.dispose();
    }
  });

  it("swings the smear away from the limit when the aim leaves too little room", async () => {
    const h = harness({ amplitudeV: 0.3 }, { led: { L: { x: 9.8, y: -0.08 } } });
    try {
      await h.until("aim", "passed");
      expect(h.state.aim!.room.L!.short).toBe(true);
      h.command("advance");
      await h.until("pattern", "passed");
      const view = h.state.pattern!.eyes.L!;
      expect(view.sweep!.centerV).toBeLessThan(view.room!.aimV);
      expect(view.sweep!.centerV + view.sweep!.amplitudeV).toBeLessThanOrEqual(10 + 1e-9);
      expect(view.room!.spanV).not.toBeNull();
    } finally {
      await h.dispose();
    }
  });

  it("reads the probe's image scale without a bias from the mirror's transit", async () => {
    const h = harness();
    try {
      await h.until("aim", "passed");
      h.command("advance");
      await h.until("pattern", "passed");
      const k = h.state.pattern!.eyes.L!.pxPerV!;
      expect(Math.abs(Math.hypot(k.x, k.y) / Math.hypot(110, -5) - 1)).toBeLessThan(0.01);
    } finally {
      await h.dispose();
    }
  });
});
