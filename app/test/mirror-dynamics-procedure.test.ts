// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { PATTERN_MIN_DOTS } from "@modules/calibrate-dynamics/procedure";
import { harness, saved } from "./helpers/mirror-dynamics-harness";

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
});
