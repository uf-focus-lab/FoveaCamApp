// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { calibrateDynamics } from "@modules/calibrate-dynamics/contract";
import { PATTERN_MIN_DOTS, type StepId } from "@modules/calibrate-dynamics/procedure";
import type { LiveSettings } from "@modules/calibrate-dynamics/study";
import type { ResourceSessionDefinition } from "@orchestrator/resource-session";
import type { TelemetryOf } from "@lib/orchestrator/protocol";

vi.mock("@orchestrator/store-hub", () => ({ read: async () => null, update: async () => {} }));
vi.mock("@orchestrator/resource-session", () => ({
  defineResourceSession: (_name: string, _contract: unknown, build: Function) => build,
}));
// The "hardware" here is the simulator too, so saving runs as it would on a rig.
vi.mock("@modules/calibrate-dynamics/hardware-rig", async () => {
  const { openSimRig } = await import("@modules/calibrate-dynamics/sim-rig");
  return { openHardwareRig: (s: LiveSettings) => openSimRig(s, { fault: s.simFault, width: 256, height: 192 }) };
});
const saved = vi.hoisted(() => [] as unknown[]);
vi.mock("@orchestrator/controller-calibration", () => ({
  saveToController: async (records: unknown[]) => { saved.push(...records); return "saved"; },
}));

import calibrateDynamicsSession from "@modules/calibrate-dynamics/session";
import { openSimRig } from "@modules/calibrate-dynamics/sim-rig";

const base: LiveSettings = { source: "rig", study: "quick", eye: "L", autoAlign: true, hz: 1000, dutyPct: 1,
  thresholdPct: 12, amplitudeV: 0.5, gainDb: 0 };

function harness(settings: Partial<LiveSettings> = {}) {
  const state = { ...calibrateDynamics.telemetry };
  const frames = new Set<string>();
  const cleanups: Array<() => Promise<void>> = [];
  const fake = {
    resetTelemetry() { Object.assign(state, calibrateDynamics.telemetry); },
    telemetry(patch: Partial<TelemetryOf<typeof calibrateDynamics>>) { Object.assign(state, patch); },
    frame(name: string) { frames.add(name); },
  };
  const make = calibrateDynamicsSession({} as never, {} as never, s => openSimRig(s, { fault: s.simFault, width: 256, height: 192 })) as
    unknown as (session: typeof fake) => ResourceSessionDefinition<typeof calibrateDynamics>;
  const def = make(fake);
  def.activate({ defer: cb => cleanups.push(async () => { await cb(); }) } as Parameters<typeof def.activate>[0], {} as never);
  def.commands.prepare({ ...base, ...settings }, {} as never);
  const until = (step: StepId, state2: "passed" | "failed") =>
    vi.waitFor(() => expect(state.steps[step]).toBe(state2), { timeout: 30_000, interval: 20 });
  const command = <K extends "advance" | "retry" | "rerun" | "stop" | "save">(name: K, arg?: unknown) =>
    (def.commands[name] as (a: unknown, c: never) => unknown)(arg, {} as never);
  return { state, frames, def, until, command, dispose: async () => { for (const cb of cleanups.reverse()) await cb(); } };
}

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
      await vi.waitFor(() => expect(h.state.phase).toBe("idle"));
      await h.def.commands.save({ eyes: ["L"] }, {} as never);
      expect(h.state.saved?.provisional).toBe(false);
      expect(saved).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  }, 60_000);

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
  }, 60_000);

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
      expect(Math.abs(view.measuredHz! / 850 - 1)).toBeLessThan(0.02);
      expect(() => h.command("advance")).toThrow();
    } finally {
      await h.dispose();
    }
  }, 30_000);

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
  }, 30_000);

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
  }, 60_000);

  it("fails Fit without a gain source, then fails Verify when the planner ignores the record", async () => {
    const fit = harness({ simFault: "fit" });
    try {
      for (const step of ["aim", "pattern", "axes", "scan"] as const) {
        await fit.until(step, "passed");
        fit.command("advance");
      }
      await fit.until("fit", "failed");
      expect(fit.state.result?.issues.join()).toMatch(/gain/);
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
  }, 120_000);
});
