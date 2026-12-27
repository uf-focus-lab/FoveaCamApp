// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import type { MirrorRecord } from "core/Motion";
import { writeFileSync } from "node:fs";
import { harness, saved } from "./helpers/mirror-dynamics-harness";

describe("Mirror Dynamics Frequency response on the simulated rig", () => {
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
});
