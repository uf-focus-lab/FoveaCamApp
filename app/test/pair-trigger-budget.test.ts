// Coverage for the fovea-pair trigger budget: the ONE derivation both
// multi-fovea (pulse + scheduler pacing) and manage-cameras (readout row) use.
// The exposure-vs-pulse authority flip point lives inside this function — see
// the AUTHORITY comment in @lib/camera-config.

import { describe, expect, it } from "vitest";
import { TRIGGER_FRAME_MARGIN_US, pairTriggerBudget } from "@lib/camera-config";

describe("pairTriggerBudget", () => {
  it("pulse covers the slower eye's exposure, in WIRE µs (never scaled ×1000)", () => {
    const exposureUsR = 12000;
    const b = pairTriggerBudget({ exposureUsL: 8000, exposureUsR });
    // `FrameArg.pulse` is microseconds — the pulse IS the exposure µs, verbatim.
    // A ×1000 here (the trigger-freeze bug: 16.7 ms → 16.7 s) would fail this.
    expect(b.pulseUs).toBe(Math.round(exposureUsR));
  });

  it("interval = settle + exposure + margin when no readout rate is known", () => {
    const b = pairTriggerBudget({
      exposureUsL: 10000,
      exposureUsR: 4000,
      settleUs: 2000,
    });
    expect(b.minIntervalMs).toBeCloseTo((2000 + 10000 + TRIGGER_FRAME_MARGIN_US) / 1000, 9);
  });

  it("camera-reported readout floor binds when exposure is short", () => {
    // 1 ms exposure but the camera tops out at 100 Hz → 10 ms frame floor.
    const b = pairTriggerBudget({
      exposureUsL: 1000,
      exposureUsR: 1000,
      maxRateHzL: 100,
      maxRateHzR: 250,
      overlapL: true,
      overlapR: true,
    });
    expect(b.minIntervalMs).toBeCloseTo((10000 + TRIGGER_FRAME_MARGIN_US) / 1000, 9);
  });

  it("allows exposure to overlap readout when both cameras report ReadOut", () => {
    const b = pairTriggerBudget({
      exposureUsL: 20000,
      exposureUsR: 20000,
      maxRateHzL: 100, // 10 ms readout period < 20 ms exposure
      maxRateHzR: 100,
      overlapL: true,
      overlapR: true,
    });
    expect(b.minIntervalMs).toBeCloseTo((20000 + TRIGGER_FRAME_MARGIN_US) / 1000, 9);
  });

  it("paces the rig pair after the 33.031 ms exposure when FrameStart overlap is off", () => {
    const b = pairTriggerBudget({
      exposureUsL: 33031,
      exposureUsR: 33031,
      readoutUsL: 8250,
      readoutUsR: 8250,
      maxRateHzL: 162.88,
      maxRateHzR: 162.88,
    });
    expect(b.pulseUs).toBe(33031);
    expect(b.minIntervalMs).toBe(41.781);
    expect(b.postExposureMs).toBe(8.75);
  });

  it("holds for the non-overlapping eye even when the other eye allows ReadOut", () => {
    const b = pairTriggerBudget({
      exposureUsL: 4000,
      exposureUsR: 6000,
      readoutUsL: 7000,
      readoutUsR: 9000,
      overlapL: false,
      overlapR: true,
    });
    expect(b.minIntervalMs).toBe(13.5);
    expect(b.postExposureMs).toBe(7.5);
  });

  it("uses the sensor's fallback readout period while enforcing a slower configured rate cap", () => {
    const b = pairTriggerBudget({
      exposureUsL: 10000,
      exposureUsR: 10000,
      maxRateHzL: 100,
      maxRateHzR: 100,
      rateCapHzL: 20,
    });
    expect(b.minIntervalMs).toBe(50.5);
    expect(b.postExposureMs).toBe(10.5);
  });

  it("the slower camera paces the pair", () => {
    const b = pairTriggerBudget({
      exposureUsL: 1000,
      exposureUsR: 1000,
      maxRateHzL: 500, // 2 ms
      maxRateHzR: 50, // 20 ms — binds
      overlapL: true,
      overlapR: true,
    });
    expect(b.minIntervalMs).toBeCloseTo((20000 + TRIGGER_FRAME_MARGIN_US) / 1000, 9);
  });

  it("maxRateHz is the inverse of minIntervalMs", () => {
    const b = pairTriggerBudget({ exposureUsL: 5000, exposureUsR: 7000, settleUs: 500 });
    expect(b.maxRateHz * b.minIntervalMs).toBeCloseTo(1000, 6);
  });

  it("tolerates garbage inputs (NaN / negative / undefined) without going non-finite", () => {
    const b = pairTriggerBudget({
      exposureUsL: NaN,
      exposureUsR: -5,
      settleUs: Number.POSITIVE_INFINITY,
      maxRateHzL: 0,
      maxRateHzR: NaN,
    });
    expect(b.pulseUs).toBe(0);
    // Everything unknowable → the stated margin is the whole budget.
    expect(b.minIntervalMs).toBeCloseTo(TRIGGER_FRAME_MARGIN_US / 1000, 9);
    expect(Number.isFinite(b.maxRateHz)).toBe(true);
  });
});
