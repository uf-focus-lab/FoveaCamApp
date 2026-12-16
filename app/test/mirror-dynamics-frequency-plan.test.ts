// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { channels, dac2volt } from "@lib/controller-codec";
import { frequencyBlocks, frequencyVisit, sineFundamentalScale, VISITS_PER_BLOCK } from "@modules/calibrate-dynamics/frequency-plan";
import { fitPulseClock, interiorPulse } from "@modules/calibrate-dynamics/clock";
import { earliestTrigger } from "@modules/multi-fovea/planner/schedule";
import type { VisitStatus, VisitTransport } from "@orchestrator/visit-controller";

const limits = { maxMarkers: 8, maxSamples: 2048, maxDurationUs: 10_000_000 } as VisitStatus;
const link = { bias: 90, dv: 170 } as VisitTransport;
const settings = { hz: 1000, dutyPct: 1, thresholdPct: 12, amplitudeV: 4, gainDb: 0 };
const camera = { minPulseUs: 4, maxPulseUs: 1e6, maxFps: 120, readoutUs: 12_000, guardUs: 2_000, overlap: false };
const cameras = { L: camera, R: camera };
const center = { left: { x: 13.159, y: -32.641 }, right: { x: -12.7, y: 11.15 } };
const blocks = frequencyBlocks(settings.amplitudeV);

function voltage(p: typeof center.left) {
  const [a, b, c, d] = channels(p, link.bias, link.dv);
  return { x: dac2volt(a - b), y: dac2volt(c - d) };
}

describe("frequency response visits", () => {
  it("bounds the full vector speed on both quantized mirrors and returns to the aligned pose", () => {
    expect(blocks).toHaveLength(24);
    expect([...new Set(blocks.map(b => b.angleDeg))]).toEqual([0, 45, 90, 135]);
    for (const block of blocks) {
      const { motion, schedule } = frequencyVisit(block, 0, 123456, settings, cameras, limits, link, center);
      const duration = schedule.endUs - schedule.startUs;
      expect((duration * block.frequencyHz) % 1e6).toBe(0);
      expect(motion.samples.length).toBeLessThanOrEqual(512);
      expect(motion.samples[0]).toEqual({ ...center, tOffsetUs: 0 });
      expect(motion.samples.at(-1)).toEqual({ ...center, tOffsetUs: duration });
      const rad = block.angleDeg * Math.PI / 180;
      for (const side of ["left", "right"] as const) {
        const rest = voltage(center[side]);
        let maxSpeed = 0, maxRadius = 0, cross = 0, min = 0, max = 0;
        for (let i = 1; i < motion.samples.length; i++) {
          const a = motion.samples[i - 1], b = motion.samples[i];
          const p = voltage(a[side]), q = voltage(b[side]);
          const x = b[side].x - center[side].x, y = b[side].y - center[side].y;
          maxSpeed = Math.max(maxSpeed, 1000 * Math.hypot(q.x - p.x, q.y - p.y) / (b.tOffsetUs - a.tOffsetUs));
          maxRadius = Math.max(maxRadius, Math.hypot(x, y), Math.hypot(q.x - rest.x, q.y - rest.y));
          cross = Math.max(cross, Math.abs(x * Math.sin(rad) - y * Math.cos(rad)));
          const along = x * Math.cos(rad) + y * Math.sin(rad);
          min = Math.min(min, along);
          max = Math.max(max, along);
        }
        expect(maxSpeed).toBeLessThanOrEqual(0.16);
        expect(maxRadius).toBeLessThanOrEqual(4);
        expect(cross).toBeLessThan(1e-12);
        expect(max).toBeCloseTo(block.amplitudeV, 10);
        expect(min).toBeCloseTo(-block.amplitudeV, 10);
      }
    }
  });

  it("corrects the measured fundamental for linear interpolation, including 30 Hz", () => {
    for (const block of blocks.filter(b => b.angleDeg === 0 && b.waveform === "sine")) {
      const { motion: { samples } } = frequencyVisit(block, 0, 1000, settings, cameras, limits, link);
      const duration = samples.at(-1)!.tOffsetUs;
      let sine = 0, cosine = 0;
      for (let t = 0, j = 0; t < duration; t += 5) {
        while (samples[j + 1].tOffsetUs <= t) j++;
        const a = samples[j], b = samples[j + 1];
        const x = a.left.x + (b.left.x - a.left.x) * (t - a.tOffsetUs) / (b.tOffsetUs - a.tOffsetUs);
        const phase = 2 * Math.PI * block.frequencyHz * t / 1e6;
        sine += x * Math.sin(phase);
        cosine += x * Math.cos(phase);
      }
      expect(10 * sine / duration / block.amplitudeV).toBeCloseTo(sineFundamentalScale(block), 6);
      expect(10 * cosine / duration).toBeCloseTo(0, 10);
    }
  });

  it.each([200, 1000, 2000])("varies shutter phase while respecting the camera budget at %i Hz PWM", hz => {
    for (const block of blocks.filter(b => b.angleDeg === 0)) {
      const sectors = new Set<number>();
      const flashes = new Set<number>();
      for (let i = 0; i < VISITS_PER_BLOCK; i++) {
        const { schedule } = frequencyVisit(block, i, 1e6, { ...settings, hz, eye: "L" }, cameras, limits, link);
        expect(schedule.markers.length).toBe(8);
        if (block.frequencyHz === 5)
          expect(schedule.markers[7].tOffsetUs - schedule.markers[0].tOffsetUs).toBeGreaterThan(250_000);
        let ready = 50_000;
        for (const { tOffsetUs, cameras, pulseUs } of schedule.markers) {
          expect(cameras).toEqual(["L"]);
          expect(tOffsetUs).toBeGreaterThanOrEqual(ready);
          ready = earliestTrigger({ triggerUs: tOffsetUs, endUs: tOffsetUs + pulseUs }, pulseUs, camera);
          sectors.add(Math.floor((tOffsetUs * block.frequencyHz % 1e6) * 16 / 1e6));
          flashes.add(Math.round((tOffsetUs * hz % 1e6) * 96 / 1e6) % 96);
        }
        expect(ready).toBeLessThan(schedule.endUs - schedule.startUs);
      }
      expect(sectors.size).toBe(16);
      expect(flashes.size).toBe(96);
    }
  });

  it("recovers a free-running LED on a single eye with a mix of flashes in both directions", () => {
    for (const block of blocks.filter(b => b.angleDeg === 0)) {
      const period = 1e6 / 1000.028325;
      let startUs = 8_700_000_000;
      const rows = [];
      for (let i = 0; i < VISITS_PER_BLOCK; i++) {
        const { schedule } = frequencyVisit(block, i, startUs, { ...settings, eye: "R" }, cameras, limits, link, center);
        for (const { tOffsetUs, pulseUs } of schedule.markers) {
          const riseUs = startUs + tOffsetUs + 14, fallUs = riseUs + pulseUs + 10;
          const pulse = 321 + Math.round(((riseUs + fallUs) / 2 - 321) / period) * period;
          rows.push({ startUs, riseUs, fallUs, lit: pulse > riseUs - 5 && pulse < fallUs + 5 });
        }
        startUs = schedule.endUs + 83_007 + i * 1031;
      }
      const clock = fitPulseClock(rows, settings.hz, settings.dutyPct);
      expect(clock.hz).toBeCloseTo(1000.028325, 2);
      const bins = new Set<number>();
      for (const row of rows) {
        const pulse = interiorPulse(clock, 1, row.riseUs, row.fallUs);
        if (row.lit && pulse) bins.add(Math.floor(((pulse.pulseUs - row.startUs) * block.frequencyHz % 1e6) * 8 / 1e6));
      }
      expect(bins.size).toBe(8);
    }
  });

  it("rejects excess slew, invalid frequency, clipping and inadequate hardware", () => {
    const block = blocks[4];
    const visit = (b = block, caps = limits, t = link, pair = cameras) =>
      frequencyVisit(b, 0, 1000, settings, pair, caps, t, center);
    expect(() => visit({ ...block, amplitudeV: 4 })).toThrow(/slew/);
    expect(() => visit({ ...block, frequencyHz: 1000 })).toThrow(/frequency/);
    expect(() => visit(block, limits, { ...link, dv: 33 })).toThrow(/rail/);
    expect(() => visit(block, { ...limits, maxSamples: 32 })).toThrow(/sample/);
    expect(() => visit(block, { ...limits, maxMarkers: 4 })).toThrow(/markers/);
    expect(() => visit(block, { ...limits, maxDurationUs: 120_000 })).toThrow(/duration/);
    expect(() => visit(block, limits, link, { ...cameras, R: { ...camera, minPulseUs: 800 } })).toThrow(/expose/);
  });
});
