// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Mirror Link patterns as kernel scan programs (spec docs/spec/application/mirror-link.md
// §scan-patterns): the shapes, exposure windows and valid fractions the session
// streams, the refusal → control mapping, and the repeating exposure slots.
import { describe, expect, it } from "vitest";
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from "@modules/mirror-link/contract";
import { sweepUs } from "@modules/mirror-link/scan";
import {
  eyeScanPlan, nextSlotNs, planOffsetAt, planScope, refusalFor, scanProgram, ScanShapeError,
} from "@modules/mirror-link/scan-program";

const DEG = Math.PI / 180;
const profile = (patch: Partial<ScanProfile> = {}): ScanProfile => ({ ...DEFAULT_SCAN_PROFILE, ...patch });

describe("ring", () => {
  it("plays one orbit per period and exposes one orbit of each two", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "ellipse", scan_hz: 50, scan_amp: 1, scan_ratio: .5, scan_axis_deg: 30, scan_phase: Math.PI }));
    expect(plan.shape).toEqual({ kind: "ring", periodUs: 20_000, ampRad: DEG, ratio: .5, axisRad: 30 * DEG });
    expect(plan.periodUs).toBe(40_000);
    expect(plan.windows).toEqual([{ tOffsetUs: 0, pulseUs: 20_000 }]);
    expect(plan.validFraction).toBe(.5);
    expect(plan.phaseUs).toBe(10_000);
  });
});

describe("sawtooth", () => {
  it("sweeps for the period minus the return and exposes a fraction of the sweep", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "sawtooth", scan_hz: 10, scan_amp: 2, saw_return_us: 1000, saw_window: [.1, .9] }));
    expect(plan.shape).toEqual({ kind: "raster", rows: 1, rowUs: 99_000, blankUs: 0, flybackUs: 1000, ampXRad: 2 * DEG, ampYRad: 0 });
    expect(plan.windows).toEqual([{ tOffsetUs: 9900, pulseUs: 79_200 }]);
    expect(plan.validFraction).toBeCloseTo(.99);
  });

  it("is linear across the sweep and returns within the return time", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "sawtooth", scan_hz: 10, scan_amp: 1, saw_return_us: 10_000 }));
    expect(planOffsetAt(plan, 0).x).toBeCloseTo(-DEG);
    expect(planOffsetAt(plan, 45_000).x).toBeCloseTo(0);
    expect(planOffsetAt(plan, 90_000).x).toBeCloseTo(DEG);
    expect(planOffsetAt(plan, 100_000).x).toBeCloseTo(-DEG);
    expect(planOffsetAt(plan, 30_000).y).toBe(0);
  });

  it("cannot be drawn when the return leaves no sweep", () => {
    const p = profile({ scan_mode: "sawtooth", scan_hz: 100, saw_return_us: sweepUs(100) });
    expect(() => eyeScanPlan(p)).toThrow(ScanShapeError);
    try { eyeScanPlan(p); } catch (e) { expect((e as ScanShapeError).keys).toEqual(["saw_return_us", "scan_hz"]); }
  });
});

describe("programs and scope", () => {
  it("centers the program on the eye's angles", () => {
    const plan = eyeScanPlan(profile());
    expect(scanProgram(plan, { x: .01, y: .02 })).toEqual({ shape: plan.shape, center: { angles: { x: .01, y: .02 } } });
  });

  it("plots the offset path in degrees with the exposure windows", () => {
    const scope = planScope(eyeScanPlan(profile({ scan_mode: "ellipse", scan_hz: 50, scan_amp: 1.5, scan_ratio: 1 })), 8);
    expect(scope.periodUs).toBe(40_000);
    expect(Math.max(...scope.points.map(p => Math.hypot(p.x, p.y)))).toBeCloseTo(1.5);
    expect(scope.markers).toEqual([{ tOffsetUs: 0, pulseUs: 20_000 }]);
  });
});

describe("refusals", () => {
  it("names the edited shape controls, else the fault's own controls", () => {
    const accepted = profile({ scan_mode: "ellipse" });
    expect(refusalFor("Slew", { ...accepted, scan_hz: 300 }, accepted)).toEqual({ fault: "Slew", keys: ["scan_hz"] });
    expect(refusalFor("Range", accepted, null)).toEqual({ fault: "Range", keys: ["scan_amp"] });
    expect(refusalFor("Accel", profile({ scan_mode: "sawtooth" }), null))
      .toEqual({ fault: "Accel", keys: ["scan_hz", "saw_return_us"] });
    expect(refusalFor("Shape", profile({ scan_mode: "zigzag" }), null).keys).toContain("zigzag_rows");
  });
});

describe("exposure slots", () => {
  it("picks the earliest slot of the series at or after the deadline", () => {
    expect(nextSlotNs(1_000n, 100n, 950n)).toBe(1_000n);
    expect(nextSlotNs(1_000n, 100n, 1_001n)).toBe(1_100n);
    expect(nextSlotNs(1_000n, 100n, 1_100n)).toBe(1_100n);
    expect(nextSlotNs(1_000n, 100n, 720n)).toBe(800n);
  });
});
