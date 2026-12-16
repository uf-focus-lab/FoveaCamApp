// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { it, expect } from "vitest";
import { solvePeriodicMotion } from "@modules/multi-fovea/planner/dynamics/solver";
import { recordedPeriodicInput } from "./helpers/periodic-motion";
import { simulateOrbitStop, simulatePeriodicWire } from "./helpers/periodic-wire";

const degree = Math.PI / 180;

it("covers the recorded three-target 50 ms loop at 120 Hz with ±100 µs timing uncertainty", () => {
  const input = recordedPeriodicInput();
  const result = solvePeriodicMotion(input);
  expect(result.samples).toHaveLength(1001);
  expect(result.samples.at(-1)).toEqual({ ...result.samples[0], tOffsetUs: input.periodUs });
  expect(result.peakVolts).toBeCloseTo(15.1, 0);
  expect(result.peakSlewVoltsPerMs).toBeCloseTo(7.8, 1);
  for (const metrics of Object.values(result.metrics)) {
    expect(metrics.rmsRad / degree).toBeLessThan(.008);
    expect(metrics.peakRad / degree).toBeLessThan(.020);
    expect(metrics.shiftedPeakRad / degree).toBeGreaterThan(.035);
    expect(metrics.shiftedPeakRad / degree).toBeLessThan(.040);
  }
});

it("compensates each eye's measured response and handles windows crossing the phase origin", () => {
  const input = recordedPeriodicInput();
  input.periodUs = 10_000;
  input.samples = Array.from({ length: 200 }, (_, i) => {
    const phase = 2 * Math.PI * i / 200;
    const p = { x: .1 * degree * Math.cos(phase), y: .1 * degree * Math.sin(phase) };
    return { tOffsetUs: i * 50, angles: { left: p, right: p } };
  });
  input.windows = [{ tOffsetUs: 9000, pulseUs: 10_000, cameras: ["L", "R"] }];
  const model = { ...input.models.L.x, resonanceBoundsHz: [317, 317] as const, qBounds: [13, 13] as const };
  input.models = {
    L: { x: model, y: model },
    R: { x: { ...model, delayUs: 1000 }, y: model },
  };
  const { samples, metrics } = solvePeriodicMotion(input);
  // Reference model at 100 Hz has magnitude 0.5426, with ~5376 µs phase delay.
  const p = samples[0].angles.left;
  expect(Math.hypot(p.x,p.y) / degree).toBeCloseTo(.1 / .5426, 4);
  const leadUs = ((Math.atan2(p.y,p.x) / (2 * Math.PI)) + 1) * input.periodUs;
  expect(leadUs).toBeCloseTo(5376, 0);
  expect(samples[0].angles.right.x).toBeCloseTo(samples[20].angles.left.x, 8);
  expect(samples[0].angles.right.y).toBeCloseTo(p.y, 8);
  expect(metrics.L.peakRad / degree).toBeLessThan(.0001);
  expect(metrics.R.shiftedPeakRad / degree).toBeCloseTo(.00628, 4);
});

it("keeps an unused mirror stationary and rejects an out-of-bounds command after conversion", () => {
  const input = recordedPeriodicInput();
  input.windows = input.windows.map(w => ({ ...w, cameras: ["L"] }));
  const result = solvePeriodicMotion(input);
  expect(new Set(result.samples.map(s => s.right.x)).size).toBe(1);
  expect(new Set(result.samples.map(s => s.right.y)).size).toBe(1);
  expect(result.samples[0].angles.right).toEqual(input.samples[0].angles.right);
  expect(() => solvePeriodicMotion({ ...input, voltageLimit: 10 })).toThrow(/voltage/);
});

it("round-trips a cache-sized bank through the visit encoder and measures held-command transients", async () => {
  const { points, ...report } = await simulatePeriodicWire();
  expect(points).toHaveLength(501);
  expect(points[0]).toEqual(points.at(-1));
  expect(report.pulses).toEqual([[6, 3000, 10000], [6, 20000, 10000], [6, 37000, 10000]]);
  expect(report.first?.bytes).toBe(10_672);
  expect(report.repeat).toEqual({ bytes: 117, reusedFrom: 1 });
  expect(report.maxSlew).toBeLessThan(8);
  expect(report.maxPredictionError / degree).toBeLessThan(.0002);
  expect(report.startup[0] / degree).toBeCloseTo(.427, 2);
  expect(report.startup[1] / degree).toBeLessThan(.00015);
  expect(report.startup[2] / degree).toBeLessThan(.00015);
  expect(report.maxTravelAtBoundary / degree).toBeCloseTo(.287, 2);
  expect(report.maxTravelAfterHold / degree).toBeCloseTo(1.234, 2);
  const { best, primed } = report;
  expect(best.startUs).toBe(37_900);
  expect(best.drift / degree).toBeCloseTo(.147, 2);
  expect(best.startup[0] / degree).toBeCloseTo(.056, 2);
  expect(best.startup[1] / degree).toBeLessThan(.00015);
  expect(primed.pulses).toEqual([[6, 52_100, 10_000], [6, 68_100, 10_000], [6, 85_100, 10_000]]);
  const shift = (best.startUs - 3000) / 100;
  expect(primed.points).toEqual(Array.from({ length: 1001 }, (_, i) => points[(i + shift) % 500]));
});

it("a smooth orbital stop reduces travel at the cost of longer settling", () => {
  const hold = simulateOrbitStop(0), taper = simulateOrbitStop(2500);
  expect(hold.maxTravel / degree).toBeCloseTo(.285, 2);
  expect(taper.maxTravel / degree).toBeCloseTo(.196, 2);
  expect(taper.maxSlew).toBeLessThan(2.4);
  expect(taper.settledUs).toBeGreaterThan(hold.settledUs);
  expect(taper.settledUs).toBeLessThan(11_000);
});
