// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { estimateLive, type LiveObservation } from "@modules/calibrate-dynamics/live-estimate";
import { calibrationVisit, reversalAt, SWEEP_US, VISITS_PER_AXIS } from "@modules/calibrate-dynamics/live-plan";
import type { VisitStatus, VisitTransport } from "@orchestrator/visit-controller";

const settings = { hz: 1000, dutyPct: 1, sweepUs: SWEEP_US };
const delays = { L: { x: 5383, y: 5400 }, R: { x: 5365, y: 5383 } };

function pwmRun(hz = settings.hz) {
  const camera = { minPulseUs: 4, maxPulseUs: 1e6, readoutUs: 8250, maxFps: 120, guardUs: 750 };
  const limits = { maxMarkers: 8, maxSamples: 512, maxDurationUs: 1e6 } as VisitStatus;
  const link = { bias: 90, dv: 75 } as VisitTransport;
  let startUs = 8_700_000_000;
  const rows: LiveObservation[] = [];
  const period = 1e6 / (hz + 0.0283);
  for (const axis of ["x", "y"] as const) {
    for (let i = 0; i < VISITS_PER_AXIS; i++) {
      const plan = calibrationVisit(axis, axis === "x" ? i : VISITS_PER_AXIS + i, startUs, { hz, dutyPct: 1, thresholdPct: 10, amplitudeV: 2, gainDb: 7 },
        { L: camera, R: camera }, limits, link);
      for (const { tOffsetUs, pulseUs } of plan.schedule.markers) {
        const triggerUs = startUs + tOffsetUs;
        const reversalUs = reversalAt(startUs, triggerUs);
        for (const eye of ["L", "R"] as const) {
          const riseUs = triggerUs + (eye === "L" ? 14 : 18), fallUs = riseUs + pulseUs + 10;
          const pulse = 123 + Math.round(((riseUs + fallUs) / 2 - 123) / period) * period;
          const t = (pulse - reversalUs - delays[eye][axis]) / 1000;
          const px = 500 + (axis === "x" ? 4 : -3) * Math.abs(t - 100 * Math.round(t / 100)) + 7 * Math.sin(i) + 0.03 * Math.cos(t);
          const spot = pulse > riseUs - period * 0.005 && pulse < fallUs + period * 0.005 ? { x: 700, y: 500, [axis]: px, peak: 2100 } : undefined;
          rows.push({ eye, axis, visit: plan.visit, riseUs, fallUs, reversalUs, spot });
        }
      }
      startUs = plan.schedule.endUs + 50431 + (i * 3711) % 6901;
    }
  }
  return rows;
}

it.each([200, 1000, 2000])("recovers all four delays with the live visit plan and a drifting %i Hz LED", hz => {
  const result = estimateLive(pwmRun(hz), { ...settings, hz });
  expect(result.clock.hz).toBeCloseTo(hz + 0.0283, 3);
  expect(Math.abs(result.correctionUs - 5383)).toBeLessThan(12);
  for (const c of result.channels) {
    expect(Math.abs(c.delayUs - delays[c.eye][c.axis])).toBeLessThan(25);
    expect(c.validationCount).toBeGreaterThan(8);
    expect(Math.abs(c.delayUs - c.validationUs)).toBeLessThan(30);
  }
});

it("rejects a stationary reflection and an emitter that is always lit", () => {
  const rows = pwmRun();
  for (const r of rows) if (r.spot) r.spot.x = 730;
  expect(() => estimateLive(rows, settings)).toThrow(/L X/);
  for (const r of rows) r.spot = { x: 730, y: 480, peak: 2015 };
  expect(() => estimateLive(rows, settings)).toThrow(/lit and dark/);
});

it("measures a single neutral fovea when the other cannot see the LED", () => {
  const result = estimateLive(pwmRun().filter(r => r.eye === "L"), { ...settings, eye: "L" });
  expect(result.channels.map(c => c.eye + c.axis)).toEqual(["Lx", "Ly"]);
  for (const c of result.channels) expect(Math.abs(c.delayUs - delays.L[c.axis])).toBeLessThan(25);
});
