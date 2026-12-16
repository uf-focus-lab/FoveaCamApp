// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { demoDelay, demoSettings, demoSource } from "@modules/calibrate-dynamics/demo";
import { identifyResponse } from "@modules/calibrate-dynamics/identification";
import { fitPulseClock } from "@modules/calibrate-dynamics/clock";
import response from "./fixtures/mirror-response-120.json";
import { detectSpots, measure, voltage } from "@modules/calibrate-dynamics/analysis";

it("measures independently calibrated X and reverse Y pulse trains from sensor samples", async () => {
  const source = demoSource();
  for (const [i, frame] of source.frames.entries()) {
    const spots = detectSpots(await source.load(i), 12);
    expect(spots).toHaveLength(16);
    const result = measure(spots, frame, demoSettings(frame.eye));
    expect(result.reason).toBe("");
    expect(Math.abs(result.fit!.delayUs - demoDelay[frame.eye])).toBeLessThan(5);
    expect(result.fit!.rmsPx).toBeLessThan(0.1);
    expect(result.samples[0].speedMidpointUs).toBeNull();
    expect(result.samples[1]).toMatchObject({ us: 1500, speedMidpointUs: 1000 });
    expect(Math.sign(result.samples[1].speedPxMs!)).toBe(frame.eye === "L" ? 1 : -1);
  }
});

it("keeps free-running speed relative and rejects a missing pulse, a reversal and an incorrect reference", async () => {
  const source = demoSource();
  const frame = source.frames[0];
  const spots = detectSpots(await source.load(0), 12);
  const settings = demoSettings("L");
  const free = measure(spots, frame, { ...settings, reference: null });
  expect(free.samples[1].speedPxMs).toBeGreaterThan(0);
  expect(free.samples[1]).toMatchObject({ us: 1000, speedMidpointUs: 500 });
  expect(free.fit).toBeNull();
  const missing = measure(spots.toSpliced(6, 1), frame, settings);
  expect(missing.samples.every(s => s.speedPxMs === null)).toBe(true);
  const reversal = { ...frame, command: frame.command.map(k => ({ ...k, x: Math.abs(k.x) })) };
  expect(measure(spots, reversal, settings).fit).toBeNull();
  settings.reference!.zeroPx += 150;
  expect(measure(spots, frame, settings).fit).toBeNull();
});

it("detects a single-channel Bayer source while excluding hot pixels and marking clipped spots", () => {
  const pixels = new Uint16Array(64 * 16);
  for (const center of [0, 16, 32]) {
    for (let x = Math.max(0, center - 2); x <= center + 2; x += 2) {
      for (let y = 4; y <= 8; y += 2) pixels[y * 64 + x] = center === 16 ? 4095 : 2250;
    }
  }
  pixels[42] = 4095;
  const spots = detectSpots({ width: 64, height: 16, max: 4095, pixels }, 12);
  expect(spots.map(p => p.rejection)).toEqual(["edge", "saturated", undefined]);
  expect(spots[2].x).toBe(32);
});

it("fits an optical lag beyond 5 ms when the recorded command history covers it", () => {
  const frame = demoSource().frames[0];
  const settings = demoSettings(frame.eye);
  const spots = Array.from({ length: 16 }, (_, i) => ({
    x: settings.reference!.zeroPx + settings.reference!.pxPerVolt * voltage(frame.command, 500 + i * 1000 - 5350, "x")!,
    y: 100, peak: 3200,
  }));
  expect(measure(spots, frame, settings).fit?.delayUs).toBe(5350);
});

it("recovers the free-running PWM clock across short exposures with variable visit spacing", () => {
  const period = 1e6 / 1000.0283;
  const rows = Array.from({ length: 480 }, (_, i) => {
    const riseUs = 12_000_000_000 + i * 66826 + (1373 * i) % 5000;
    const fallUs = riseUs + 685;
    const cycles = ((riseUs + fallUs) / 2 - 123) / period;
    return { riseUs, fallUs, lit: Math.abs(cycles - Math.round(cycles)) * period < 347.5 };
  });
  const clock = fitPulseClock(rows, 1000, 1);
  expect(clock.hz).toBeCloseTo(1000.0283, 3);
  expect(clock.mismatches).toBeLessThan(3);
});

it("reproduces four 120 Hz LED response fits with held-out midpoint checks and no active calibration", async () => {
  const draft = await identifyResponse(JSON.stringify(response));
  expect(draft.status).toBe("draft");
  expect(draft.sourceHash).toMatch(/^[0-9a-f]{64}$/);
  const axes = [draft.eyes.L.x, draft.eyes.L.y, draft.eyes.R.x, draft.eyes.R.y];
  expect(axes.map(axis => Math.round(axis.opticalDelayUs))).toEqual([5383, 5400, 5365, 5383]);
  for (const axis of axes) {
    expect(axis.timingUncertaintyUs).toBeGreaterThan(0);
    expect(axis.timingUncertaintyUs).toBeLessThan(250);
    expect(axis.afterPx).toBeLessThan(0.6);
  }
});

it("refuses partial, saturated or demo evidence when exporting a timing draft", async () => {
  const partial = structuredClone(response);
  partial.motion.fits.pop();
  await expect(identifyResponse(JSON.stringify(partial))).rejects.toThrow(/both mirrors/);
  const saturated = structuredClone(response);
  saturated.midpointValidation.runs[0].saturated = true;
  await expect(identifyResponse(JSON.stringify(saturated))).rejects.toThrow(/unsaturated/);
  await expect(identifyResponse(JSON.stringify({ ...response, synthetic: true }))).rejects.toThrow(/measured/);
});
