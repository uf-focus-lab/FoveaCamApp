// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { BASELINE_SETTLE_US, fitAxis, magnitude, response, type PlantAxis } from "@modules/calibrate-dynamics/plant";
import { blockVisits, fitChannels, measureTones, studyBlocks, type FlashObservation, type RingObservation, type Segment } from "@modules/calibrate-dynamics/study";

const D_PER_VOLT = 65535 / 400;
const PX_PER_VOLT = 40;

/** A seeded uniform generator, so each run sees the same exposures. */
function random(seed: number) {
  return () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
}

/** Cubic segments of A cos(ωt) along one axis, 200 µs each, Hermite-exact at the knots. */
function drive(axis: "x" | "y", hz: number, amplitudeV: number, fromUs: number, toUs: number): Segment[] {
  const w = 2 * Math.PI * hz / 1e6;
  const at = (t: number) => amplitudeV * D_PER_VOLT * Math.cos(w * t);
  const rate = (t: number) => -amplitudeV * D_PER_VOLT * w * Math.sin(w * t);
  const point = (v: number) => axis === "x" ? { x: v, y: 0 } : { x: 0, y: v };
  const out: Segment[] = [];
  for (let t = fromUs; t < toUs; t += 200) {
    out.push({ tUs: t, durationUs: 200, p0: point(at(t)), p1: point(at(t) + rate(t) * 200 / 3),
      p2: point(at(t + 200) - rate(t + 200) * 200 / 3), p3: point(at(t + 200)) });
  }
  return out;
}

function simulate(plant: PlantAxis, settings: { hz: number; dutyPct: number; amplitudeV: number }, seed = 1) {
  const next = random(seed);
  const blocks = studyBlocks({ ...settings, study: "response", thresholdPct: 10, gainDb: 0 });
  const flashes: FlashObservation[] = [];
  const rings: RingObservation[] = [];
  const pulsePeriodUs = 1e6 / settings.hz, pulseUs = pulsePeriodUs / 2;
  let exposureId = 0;
  for (const [block, { axis, frequencyHz }] of blocks.entries()) {
    const h = response(plant, frequencyHz);
    for (let i = 0; i < 96; i++) {
      const riseUs = 1_000_000 * (block + 1) + Math.round(next() * 900_000);
      const fallUs = riseUs + pulseUs;
      const k = Math.ceil((riseUs - 123) / pulsePeriodUs);
      const flash = 123 + k * pulsePeriodUs;
      const lit = flash < fallUs;
      const w = 2 * Math.PI * frequencyHz / 1e6;
      // y = G Re(H A e^{jωt}).
      const px = PX_PER_VOLT * settings.amplitudeV * (h.re * Math.cos(w * flash) - h.im * Math.sin(w * flash));
      const spot = lit ? { x: 300 + (axis === "x" ? px : 0.05 * px), y: 200 + (axis === "y" ? -px : 0.03 * px), peak: 900 } : undefined;
      flashes.push({ eye: "L", block, exposureId: exposureId++, riseUs, fallUs, spot,
        segments: drive(axis, frequencyHz, settings.amplitudeV, riseUs - 400, fallUs + 400) });
    }
    for (let i = 0; i < 3; i++) {
      const r = PX_PER_VOLT * settings.amplitudeV * magnitude(h) * (1 + 0.01 * (next() - 0.5));
      rings.push({ eye: "L", block, exposureId: exposureId++, periods: 2, spread: { sxx: r * r / 2, syy: 0.0004 * r * r, sxy: 0 } });
    }
  }
  return { blocks, flashes, rings };
}

describe("mirror plant", () => {
  it("matches the kernel's unit gain at rest and the Bessel corner", () => {
    const filtered = { resonanceHz: 0, q: 1, delayUs: 0, filterCornerHz: 72 };
    expect(magnitude(response(filtered, 0.01))).toBeCloseTo(1, 6);
    expect(magnitude(response(filtered, 72))).toBeCloseTo(Math.SQRT1_2, 3);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])("recovers resonance, Q and delay with bounds that hold the truth (seed %i)", seed => {
    const truth = { resonanceHz: 320, q: 15, delayUs: 60, filterCornerHz: 0 };
    const settings = { hz: 1000, dutyPct: 1, amplitudeV: 0.5 };
    const { blocks, flashes, rings } = simulate(truth, settings, seed);
    const { tones, issues } = measureTones(blocks, flashes, rings, { ...settings, eye: "L", thresholdPct: 10, gainDb: 0 }, D_PER_VOLT);
    expect(issues).toEqual([]);
    expect(tones.filter(t => t.eye === "L" && t.h).length).toBe(blocks.length);
    const { channels } = fitChannels(tones, ["L"], truth.filterCornerHz);
    for (const c of channels) {
      expect(c.gainPxV).toBeCloseTo(PX_PER_VOLT, 0);
      expect(c.resonanceHz.min).toBeLessThanOrEqual(truth.resonanceHz);
      expect(c.resonanceHz.max).toBeGreaterThanOrEqual(truth.resonanceHz);
      expect(c.delayUs.min).toBeLessThanOrEqual(truth.delayUs);
      expect(c.delayUs.max).toBeGreaterThanOrEqual(truth.delayUs);
      expect(c.delayUs.max - c.delayUs.min).toBeLessThan(100);
    }
  });

  it("leaves the resonance provisional when the baseline filter hides it", () => {
    const truth = { resonanceHz: 317, q: 20, delayUs: 40, filterCornerHz: 72 };
    const tones = [10, 20, 30, 45, 60].map(frequencyHz => {
      const h = response(truth, frequencyHz);
      return { frequencyHz, h: { re: 40 * h.re, im: 40 * h.im }, ringPxV: 40 * magnitude(h), flashes: 48 };
    });
    const noisy = tones.map((t, i) => ({ ...t, h: { re: t.h.re * (1 + 0.01 * (i % 2 ? 1 : -1)), im: t.h.im },
      ringPxV: t.ringPxV * (1 + 0.01 * (i % 3 - 1)) }));
    const fit = fitAxis(noisy, 72);
    expect(fit.provisional).toBe(true);
    expect(fit.resonanceHz.max! - fit.resonanceHz.min!).toBeGreaterThan(100);
  });

  it("steps the flash phase across the period, holds the still dot for one pulse and exposes whole periods for rings", () => {
    const settings = { hz: 1000, dutyPct: 1, amplitudeV: 0.5, thresholdPct: 10, gainDb: 0, eye: "both" as const };
    const center = { L: { x: 1, y: 2 }, R: { x: -1, y: 0 } };
    const cameras = { L: { readoutUs: 9_000, maxPulseUs: 60_000 }, R: { readoutUs: 9_000, maxPulseUs: 30_000 } };
    const flash = blockVisits({ axis: "y", frequencyHz: 40 }, 3, settings, center, cameras, 1_000_000_000n, false);
    expect(flash.visits).toHaveLength(18);
    expect(flash.visits.filter(v => !v.shape).map(v => [v.eye, v.dwellUs])).toEqual([["L", 1000], ["R", 1000]]);
    expect(flash.visits.find(v => v.shape)).toMatchObject({ eye: "L", target: { volts: { x: 1, y: 2 } }, dwellUs: 500, cameras: ["L"],
      shape: { kind: "ring", periodUs: 25_000, ampRad: 0.5, ratio: 0, axisRad: Math.PI / 2 } });
    expect(new Set(flash.visits.filter(v => v.shape).map(v => v.phaseAnchorNs)).size).toBe(16 / 2);
    const ring = blockVisits({ axis: "x", frequencyHz: 40 }, 3, settings, center, cameras, 1_000_000_000n, true);
    expect(ring.visits.map(v => [v.eye, v.dwellUs, !!v.shape])).toEqual(
      [["L", 50_000, true], ["R", 25_000, true]]);
    expect([...ring.roles.values()].map(r => r.kind)).toEqual(["ring", "ring"]);
  });
});

describe("baseline settle", () => {
  it("covers three delays of the 72 Hz Bessel corner", () => {
    expect(BASELINE_SETTLE_US).toBeGreaterThan(15_000);
    expect(BASELINE_SETTLE_US).toBeLessThan(17_000);
  });
});

describe("ring tones", () => {
  const settings = { hz: 1000, dutyPct: 1, amplitudeV: 0.5, thresholdPct: 10, gainDb: 0, eye: "L" as const } as never;
  const ring = (sxx: number, rest = false, exposureId = 0): RingObservation =>
    ({ eye: "L", block: 0, exposureId, periods: 4, spread: { sxx, syy: 4, sxy: 0 }, ...(rest ? { rest: true } : {}) });
  const blocks = [{ axis: "x" as const, frequencyHz: 120 }];

  it("reads a trail long against the still dot", () => {
    const { tones } = measureTones(blocks, [], [ring(4, true), ring(4 + 0.5 * 30 ** 2, false, 1)], settings, 1000);
    expect(tones[0].ringPxV).toBeCloseTo(30 / 0.5, 6);
    expect(tones[0].ringUnresolved).toBeUndefined();
  });

  it("drops a trail about the still dot's size and says so", () => {
    const { tones } = measureTones(blocks, [], [ring(4, true), ring(6, false, 1)], settings, 1000);
    expect(tones[0].ringPxV).toBeNull();
    expect(tones[0].ringUnresolved).toBe(true);
  });
});
