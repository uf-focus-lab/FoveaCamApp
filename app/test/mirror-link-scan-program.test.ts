// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Mirror Link patterns as kernel scan programs (spec docs/spec/application/mirror-link.md
// §scan-patterns): the shapes the session streams, the windows and valid
// fractions taken from the planner's timing, the refusal → control mapping,
// and the repeating exposure slots.
import { describe, expect, it } from "vitest";
import type { ScanTiming } from "core/Motion";
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from "@modules/mirror-link/contract";
import {
  appliedScan,
  exposedSpan, eyeScanPlan, flownPath, nextSlotNs, nominalScan, planPath, refusalFor, scanOffsetAt, scanProgram, scanScope,
} from "@modules/mirror-link/scan-program";

const DEG = Math.PI / 180;
const profile = (patch: Partial<ScanProfile> = {}): ScanProfile => ({ ...DEFAULT_SCAN_PROFILE, ...patch });
const timing = (patch: Partial<ScanTiming>): ScanTiming => ({
  periodUs: 0, rows: 1, rowUs: 0, turnUs: 0, backUs: 0, sweeps: [], validFraction: 0, fastest: true, reach: 1, toleranceD: 3, residualD: 0, residualRad: 0,
  limitUse: { acceleration: 0, slew: 0, voltage: 0 }, ...patch,
});

describe("ring", () => {
  it("plays one orbit per period and exposes the first orbit of each two", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "ellipse", scan_hz: 50, scan_amp: 1, scan_ratio: .5, scan_axis_deg: 30, scan_phase: Math.PI }));
    expect(plan.shape).toEqual({ kind: "ring", periodUs: 20_000, ampRad: DEG, ratio: .5, axisRad: 30 * DEG });
    expect(plan.fastest).toBeUndefined();
    expect(plan.periodUs).toBe(40_000);
    expect(plan.phaseUs).toBe(10_000);
    const drawn = appliedScan(plan, timing({ periodUs: 20_000, rows: 0, sweeps: [{ startUs: 0, lengthUs: 20_000 }], validFraction: 1, fastest: false }));
    expect(drawn.periodUs).toBe(40_000);
    expect(drawn.windows).toEqual([{ tOffsetUs: 0, pulseUs: 20_000 }]);
    expect(drawn.validFraction).toBe(.5);
  });
});

describe("sawtooth", () => {
  const plan = eyeScanPlan(profile({ scan_mode: "sawtooth", scan_hz: 10, scan_amp: 2, scan_axis_deg: 90, saw_window: [.1, .9] }));
  const drawn = appliedScan(plan, timing({ periodUs: 100_000, rowUs: 96_000, backUs: 4000, sweeps: [{ startUs: 1000, lengthUs: 94_000 }], validFraction: .94 }));

  it("asks for the fastest return at the frame period, along its axis", () => {
    expect(scanProgram(plan, { x: 0, y: 0 }).fastest).toEqual({ periodUs: 100_000 });
    expect(plan.shape).toMatchObject({ kind: "raster", rows: 1, ampXRad: 2 * DEG, ampYRad: 0, axisRad: 90 * DEG });
  });

  it("puts the window inside the planner's sweep and takes its valid fraction", () => {
    expect(drawn.windows).toEqual([{ tOffsetUs: 1000 + 9400, pulseUs: 75_200 }]);
    expect(drawn.validFraction).toBe(.94);
  });

  it("closes the window a readout before the next one opens", () => {
    const t = timing({ periodUs: 20_000, rowUs: 11_400, backUs: 8600, sweeps: [{ startUs: -50, lengthUs: 12_300 }], validFraction: .615 });
    const whole = eyeScanPlan(profile({ scan_mode: "sawtooth", scan_hz: 50, saw_window: [0, 1] }));
    expect(appliedScan(whole, t, 8116).windows).toEqual([{ tOffsetUs: -50, pulseUs: 20_000 - 8116 - 22 }]);
    expect(appliedScan(whole, t, 7000).windows).toEqual([{ tOffsetUs: -50, pulseUs: 12_300 }]);
    expect(appliedScan(whole, t, 8116).validFraction).toBe(.615);
  });

  it("crosses the amplitude in a row, along the axis, and returns in the rest", () => {
    expect(scanOffsetAt(drawn, 48_000).y).toBeCloseTo(0, 9);
    expect(scanOffsetAt(drawn, 72_000).y).toBeCloseTo(DEG, 9);
    expect(scanOffsetAt(drawn, 30_000).x).toBeCloseTo(0);
    expect(Math.abs(scanOffsetAt(drawn, 97_500).y)).toBeLessThan(2 * DEG);
  });

  it("follows the row's line past its ends where the sweep does", () => {
    const wide = appliedScan(plan, timing({ periodUs: 20_000, rowUs: 9000, backUs: 11_000, sweeps: [{ startUs: -450, lengthUs: 9900 }], validFraction: .5 }));
    expect(scanOffsetAt(wide, 0).y).toBeCloseTo(-2 * DEG, 9);
    expect(scanOffsetAt(wide, 19_550).y).toBeCloseTo(-2.2 * DEG, 9);
    expect(scanOffsetAt(wide, 9450).y).toBeCloseTo(2.2 * DEG, 9);
  });
});

describe("snake", () => {
  it("batches rows from the first row's sweep to the last row's, at the authored period", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "zigzag", zigzag_rows: 4, zigzag_batch_rows: 2,
      zigzag_row_duration_us: 9000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 10_000 }));
    expect(plan.fastest).toEqual({ periodUs: 50_000, keepPitch: true });
    const sweeps = [0, 1, 2, 3].map(k => ({ startUs: k * 11_000, lengthUs: 10_500 }));
    const drawn = appliedScan(plan, timing({ periodUs: 50_000, rows: 4, rowUs: 10_500, turnUs: 500, sweeps, validFraction: .84 }));
    expect(drawn.windows).toEqual([{ tOffsetUs: 0, pulseUs: 21_500 }, { tOffsetUs: 22_000, pulseUs: 21_500 }]);
    expect(drawn.validFraction).toBe(.84);
  });

  it("alternates frames when a batch opens within the readout of the one before, over two of the planner's periods", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "zigzag", zigzag_rows: 4, zigzag_batch_rows: 1,
      zigzag_row_duration_us: 9000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 10_000 }));
    const sweeps = [0, 1, 2, 3].map(k => ({ startUs: k * 10_000, lengthUs: 9000 }));
    const drawn = appliedScan(plan, timing({ periodUs: 60_000, rows: 4, rowUs: 9000, turnUs: 1000, sweeps, validFraction: .6 }), 2000);
    expect([drawn.periodUs, drawn.batches, drawn.validFraction]).toEqual([120_000, [0, 2, 1, 3], .3]);
    expect(drawn.windows.map(w => w.tOffsetUs)).toEqual([0, 20_000, 70_000, 90_000]);
  });

  it("exposes the outer rows no longer than the others, whatever they hold into the flyback", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "zigzag", zigzag_rows: 4, zigzag_batch_rows: 2,
      zigzag_row_duration_us: 9000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 10_000 }));
    const sweeps = [{ startUs: -3000, lengthUs: 13_000 }, { startUs: 10_000, lengthUs: 9500 }, { startUs: 20_000, lengthUs: 9500 }, { startUs: 30_000, lengthUs: 12_000 }];
    const drawn = appliedScan(plan, timing({ periodUs: 50_000, rows: 4, rowUs: 9000, turnUs: 1000, sweeps }));
    expect(drawn.windows).toEqual([{ tOffsetUs: 0, pulseUs: 19_500 }, { tOffsetUs: 20_000, pulseUs: 19_500 }]);
  });
});

describe("programs and scope", () => {
  it("centers the program on the eye's angles", () => {
    const plan = eyeScanPlan(profile());
    expect(scanProgram(plan, { x: .01, y: .02 })).toEqual({ shape: plan.shape, center: { angles: { x: .01, y: .02 } } });
  });

  it("plots the offset path in degrees; the valid band and fraction only once the planner drew it", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "ellipse", scan_hz: 50, scan_amp: 1.5, scan_ratio: 1 }));
    const idle = scanScope(nominalScan(plan), false, 8);
    expect(idle.periodUs).toBe(40_000);
    expect(Math.max(...idle.points.map(p => Math.hypot(p.x, p.y)))).toBeCloseTo(1.5);
    expect(idle).toMatchObject({ markers: [{ tOffsetUs: 0, pulseUs: 20_000 }], sweeps: [], validFraction: null });
    expect(scanScope(nominalScan(plan), true, 8).validFraction).toBe(.5);
  });
});

describe("refusals", () => {
  it("names the edited shape controls, else the amplitudes of a path out of range or the whole shape", () => {
    const accepted = profile({ scan_mode: "ellipse" });
    expect(refusalFor("Range", { ...accepted, scan_axis_deg: 45 }, accepted)).toEqual({ fault: "Range", keys: ["scan_axis_deg"] });
    expect(refusalFor("Range", accepted, null)).toEqual({ fault: "Range", keys: ["scan_amp"] });
    expect(refusalFor("Shape", profile({ scan_mode: "zigzag" }), null).keys).toContain("zigzag_rows");
  });
});

describe("residual", () => {
  const plan = eyeScanPlan(profile({ scan_mode: "sawtooth", scan_hz: 50, scan_amp: 2 }));
  const flown = (patch: Partial<ScanTiming>) =>
    appliedScan(plan, timing({ periodUs: 20_000, rowUs: 11_400, backUs: 8600, sweeps: [{ startUs: 0, lengthUs: 10_000 }], validFraction: .5, ...patch }));

  it("draws the size the planner flew", () => {
    const full = flown({}), part = flown({ reach: .9, toleranceD: 500, residualD: 480, residualRad: 3e-3 });
    const peak = (scan: typeof full) => Math.max(...scanScope(scan, true).points.map(p => Math.hypot(p.x, p.y)));
    expect(peak(part) / peak(full)).toBeCloseTo(.9, 6);
    expect(flownPath(part, 48)[1]!.x / planPath(plan, 48).offsets[1]!.x).toBeCloseTo(.9, 6);
    const ring = eyeScanPlan(profile({ scan_mode: "ellipse", scan_ratio: 1 }));
    const loop = flownPath(appliedScan(ring, timing({ periodUs: 20_000 })), 48);
    expect(loop).toHaveLength(49);
    expect(loop[48]).toEqual(loop[0]);
  });
});

describe("exposed span", () => {
  it("is the part of the asked size the windows cover, whatever they cover past it", () => {
    const plan = eyeScanPlan(profile({ scan_mode: "sawtooth", scan_hz: 50, scan_amp: 2 }));
    const span = (startUs: number, lengthUs: number, reach = 1) =>
      exposedSpan(appliedScan(plan, timing({ periodUs: 20_000, rowUs: 10_000, backUs: 10_000, reach, sweeps: [{ startUs, lengthUs }], validFraction: .5 })));
    expect(span(0, 11_000)).toBe(1);
    expect(span(5000, 8000)).toBe(.5);
    expect(span(0, 10_000, .8)).toBeCloseTo(.8, 9);
    expect(span(5000, 10_000, .8)).toBe(.5);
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
