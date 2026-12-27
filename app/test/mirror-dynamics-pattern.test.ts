// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { patternReadouts, patternReason } from "@modules/calibrate-dynamics/pattern-readouts";
import { describe, expect, it, vi } from "vitest";
import { base, harness, RIG_PSF } from "./helpers/mirror-dynamics-harness";

describe("Mirror Dynamics Pattern on the simulated rig", () => {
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
