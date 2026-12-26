// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { streakThumbs, threadLoadSampler } from "@modules/calibrate-dynamics/session";
import type { Spot } from "@modules/calibrate-dynamics/analysis";
import {
  aimPassed, aimSituation, cellReason, ellipseOf, judgeAxes, judgePattern, judgeSight, judgeVerify, measuredDuty, combineFlights, pairedSpread, pairedText, spreadPct, spreadSdPct, spreadWorse, VERIFY_FLIGHT_SD_PP, verifyRegressions, verifyRing,
  patternExposureUs, zoomAround, zoomed, type AimView, type PatternInput,
} from "@modules/calibrate-dynamics/procedure";

const size = { width: 200, height: 100, scale: 1 };

describe("Aim", () => {
  const spot = (x: number, y: number, rejection?: Spot["rejection"]): Spot => ({ x, y, peak: 900, rejection });
  const sight = (spots: Spot[], faint: { x: number; y: number } | null = null) => ({ spots, faint });
  it("passes a spot inside the ring after consecutive frames", () => {
    let view = judgeSight(sight([spot(102, 51)]), 4095, size, 5);
    expect(view.inside).toBe(true);
    view = judgeSight(sight([spot(101, 50)]), 4095, size, 5, view);
    view = judgeSight(sight([spot(101, 50)]), 4095, size, 5, view);
    expect(view.stable).toBe(3);
    expect(aimPassed({ views: { L: view }, pose: null }, ["L"], false)).toBe(true);
    expect(aimPassed({ views: { L: view }, pose: null }, ["L"], true)).toBe(false);
  });
  it("names the detector's rejection and keeps its evidence", () => {
    expect(judgeSight(sight([spot(150, 50)]), 4095, size, 5)).toMatchObject({ inside: false, rejection: null });
    expect(judgeSight(sight([]), 4095, size, 5)).toMatchObject({ rejection: "none", faint: null });
    expect(judgeSight(sight([], { x: 30, y: 40 }), 4095, size, 5)).toMatchObject({ rejection: "dim", faint: { x: 30, y: 40 } });
    expect(judgeSight(sight([spot(100, 50, "saturated")]), 4095, size, 5)).toMatchObject({ rejection: "saturated",
      spot: { x: 100, y: 50 } });
    const multiple = judgeSight(sight([spot(100, 50), spot(20, 20)]), 4095, size, 5);
    expect(multiple).toMatchObject({ rejection: "multiple", spot: null });
    expect(multiple.candidates).toEqual([{ x: 100, y: 50 }, { x: 20, y: 20 }]);
    expect(judgeSight(sight([spot(0, 50, "edge")]), 4095, size, 5)).toMatchObject({ rejection: "edge", edge: "left" });
    expect(judgeSight(sight([spot(120, 99, "edge")]), 4095, size, 5).edge).toBe("bottom");
  });
});

describe("Pattern", () => {
  const travel = 0.56, x0 = 20, pxPerV = 60 / travel;
  const mirror = Array.from({ length: 43 }, (_, i) => ({ tUs: -200 + i * 200, x: -travel / 2 + travel * (-200 + i * 200) / 8000, y: 0 }));
  const at = (t: number) => x0 + pxPerV * travel * t / 8000;
  const dot = (t: number, lengthPx = 0, rejection?: Spot["rejection"]): Spot =>
    ({ x: at(t), y: 50, peak: 900, rejection, sxx: 1.5 + lengthPx ** 2 / 12, syy: 1.5, sxy: 0 });
  const input = (spots: Spot[]): PatternInput => ({
    hz: 1000, dutyPct: 1, sweepGain: 1, size,
    low: { spot: dot(0), volts: -travel / 2 }, high: { spot: dot(8000), volts: travel / 2 },
    smear: { spots, riseUs: 0, fallUs: 8000, mirror },
  });
  const pulses = (periodUs: number, lengthPx = 0) =>
    Array.from({ length: 8 }, (_, k) => 500 + k * periodUs).filter(t => t < 8000).map(t => dot(t, lengthPx));

  it("counts the requested dots whatever the pulses' phase in a smear exposure sized for them", () => {
    // Run 19 exposed 4.93 LED periods and read 4 or 5 dots by the pulses' phase.
    const exposureUs = patternExposureUs(5, 1000, 1);
    const along = (t: number) => -travel / 2 + travel * t / exposureUs;
    const path = Array.from({ length: 41 }, (_, i) => ({ tUs: i * exposureUs / 40, x: along(i * exposureUs / 40), y: 0 }));
    const place = (t: number): Spot => ({ x: x0 + pxPerV * (along(t) + travel / 2), y: 50, peak: 900, sxx: 1.5, syy: 1.5, sxy: 0 });
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const counts = new Set<number>();
    for (let trial = 0; trial < 200; trial++) {
      const phase = random() * 1000;
      const spots = Array.from({ length: 7 }, (_, k) => phase - 1000 + k * 1000).filter(t => t >= 0 && t <= exposureUs).map(place);
      const view = judgePattern({ hz: 1000, dutyPct: 1, sweepGain: 1, size, clockHz: 1000,
        low: { spot: place(0), volts: -travel / 2 }, high: { spot: place(exposureUs), volts: travel / 2 },
        smear: { spots, riseUs: 0, fallUs: exposureUs, mirror: path } });
      counts.add(view.expected);
    }
    expect([...counts]).toEqual([5]);
  });

  it("matches every dot under its tick and never passes without a dot pitch", () => {
    const view = judgePattern({ ...input(pulses(1000)), clockHz: 1000 });
    expect(view).toMatchObject({ verdict: "no-pitch", matched: 8, expected: 8, smearHz: null });
    expect(view.measuredHz!).toBeCloseTo(1000, 0);
    expect(view.ticks).toHaveLength(8);
  });
  it("distinguishes off-comb, long dots, a continuous line, missing dots and clipping", () => {
    expect(judgePattern({ ...input(pulses(1000 / 0.9)), clockHz: 900 }).verdict).toBe("off-comb");
    expect(judgePattern(input(pulses(1000, 0.3 * 7.5)))).toMatchObject({ verdict: "long-dots" });
    expect(judgePattern(input([dot(4000, 55)])).verdict).toBe("continuous");
    expect(judgePattern(input(pulses(1000).filter((_, k) => k !== 3 && k !== 4))).verdict).toBe("missing");
    expect(judgePattern(input([...pulses(1000).slice(1), dot(500, 0, "saturated")])).verdict).toBe("saturated");
    expect(judgePattern(input([...pulses(1000).slice(1), dot(500, 0, "edge")])).verdict).toBe("clipped");
  });
  it("takes the frequency from the pulse clock alone and never a pitch through the model", () => {
    // The mirror swung 2 % short of the model: timed on the model the smear would read 2 % fast.
    const view = judgePattern({ ...input(pulses(1000 / 1.02)), clockHz: 1000.01 });
    expect(view.verdict).toBe("no-pitch");
    expect(view.smearHz).toBeNull();
    expect(judgePattern(input(pulses(1000))).measuredHz).toBeNull();
    expect(view.measuredHz).toBe(1000.01);
    expect(view.sweepGain!.measured!).toBeCloseTo(1000.01 / 1020, 3);
  });
  it("times only dots on the sweep line: stray light off it never joins the pitch fit (rig FR4 L, 1060 Hz read)", () => {
    const swingHz = 1e6 / 18000, w = 2 * Math.PI * swingHz / 1e6, amplitudePx = 100, centre = { x: 30, y: 50 };
    const onSwing = (t: number): Spot => ({ x: centre.x + amplitudePx * Math.sin(w * (t - 4000)), y: 50, peak: 900, sxx: 1.5, syy: 1.5, sxy: 0 });
    const spots = Array.from({ length: 8 }, (_, k) => onSwing(500 + k * 1000));
    const swing = { center: centre, amplitudePx, hz: swingHz, commandedV: 1 };
    const clean = judgePattern({ ...input(spots), clockHz: 1000, swing });
    expect(clean.verdict).toBe("ok");
    expect(clean.smearHz!).toBeCloseTo(1000, 0);
    // A point-like stray 300 px across the line, at 0.72 of the swing along it, as at the top of the FR4 L frame.
    const stray: Spot = { x: centre.x + 0.72 * amplitudePx, y: 50 - 300, peak: 300, sxx: 1, syy: 1, sxy: 0 };
    const view = judgePattern({ ...input([...spots, stray]), clockHz: 1000, swing });
    expect(view.verdict).toBe("ok");
    expect(view.smearHz!).toBeCloseTo(1000, 0);
    expect(view.dots).toHaveLength(8);
  });
  it("bounds a duty too short to resolve instead of reading zero", () => {
    const view = judgePattern(input(pulses(1000)));
    expect(view.dutyAtMost).toBe(true);
    expect(view.dutyPct!).toBeGreaterThan(0);
    const long = measuredDuty(Array(8).fill(1.5 + 2.25 ** 2 / 12), [1.5, 1.5], 7.5);
    expect(long.atMost).toBe(false);
    expect(long.pct).toBeCloseTo(30, 0);
  });
});

describe("Verify regressions", () => {
  const view = (spreadPct: number, beforeSpreadPct: number, spreadSdPct = 0, beforeSpreadSdPct = 0) => ({ width: 1, height: 1, scale: 1,
    after: [], before: [], spreadPct, beforeSpreadPct, spreadSdPct, beforeSpreadSdPct, verdict: "ok" as const, zoom: null });
  it("names an eye whose rings spread wider with the new records beyond both spreads' scatter (rig FR4 L 3.05% against 1.61%)", () => {
    expect(verifyRegressions({ eyes: { L: view(3.05, 1.61, 0.3, 0.3), R: view(0.43, 0.47) }, frequencies: [10, 40, 80], before: "stored" }))
      .toEqual(["L 3.0% against 1.6% stored · ± 0.3 and 0.3"]);
    expect(verifyRegressions({ eyes: { L: view(1.9, 1.6) }, frequencies: [], before: "stored" })).toEqual([]);
    expect(verifyRegressions({ eyes: { L: view(3, 9) }, frequencies: [], before: "uncompensated" })).toEqual([]);
  });

  it("reads run 13's repeat Verifies as no regression: their difference sits inside the rings' scatter", () => {
    // Same records four times: new 2.53–4.38 %, stored 3.54–4.11 %; each spread's error about 1.2 points.
    for (const [after, before] of [[2.53, 4.11], [3.17, 4.09], [4.38, 3.54], [2.49, 4.10]])
      expect(verifyRegressions({ eyes: { L: view(after, before, 1.2, 1.2) }, frequencies: [], before: "stored" })).toEqual([]);
  });

  it("pairs the two passes rate by rate: a shift both share cancels, a change of the new records' own shows", () => {
    const ring = (hz: number, radii: number[]) => ({ x: 0, y: 0, a: 1, b: 1, angleRad: 0, radiusPx: [...radii].sort((a, b) => a - b)[3], hz,
      radiiPx: radii });
    let seed = 3;
    const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.2;
    // A drift lifts the 80 Hz rings of both passes alike: stored 2.0 % → 6.0 %, new likewise; their difference stays near zero.
    const pass = (radii: number[]) => [10, 40, 80].map((hz, i) => ring(hz, Array.from({ length: 6 }, () => radii[i] + noise())));
    const same = pairedSpread(pass([100, 101, 106]), pass([100, 101, 106]))!;
    expect(Math.abs(same.diffPct)).toBeLessThan(0.5);
    expect(same.sdPct).toBeGreaterThan(0);
    expect(same.sdPct).toBeLessThan(0.3);
    const wider = pairedSpread(pass([100, 101, 109]), pass([100, 101, 106]))!;
    expect(wider.diffPct).toBeGreaterThan(2.5);
    const view = { spreadPct: 9, beforeSpreadPct: 6, spreadSdPct: 3, beforeSpreadSdPct: 3 };
    expect(spreadWorse({ ...view, paired: wider })).toBe(true);
    expect(spreadWorse(view)).toBe(false);
    // A rate one pass lacks drops out of both; one exposure per ring still pairs.
    expect(pairedSpread(pass([100, 101, 106]), pass([100, 101, 106]).slice(0, 2))!.diffPct).toBeCloseTo(
      pairedSpread(pass([100, 101, 106]).slice(0, 2), pass([100, 101, 106]).slice(0, 2))!.diffPct, 0);
    expect(pairedSpread(pass([100, 101, 106]).slice(0, 1), pass([100, 101, 106]))).toBeNull();
    const single = [10, 40].map(hz => ring(hz, [100 + hz / 40]));
    expect(pairedSpread(single, single)).toEqual({ diffPct: 0, sdPct: 0, flights: 1 });
  });

  it("holds flights of one record pair together: their mean, σ never below the between-flight floor", () => {
    // Run 18, L: the same two sets four times read −2.08, +0.43, +0.06, +0.77 pp.
    const run18 = [[-2.08, 0.49], [0.43, 0.64], [0.06, 0.28], [0.77, 0.37]].map(([diffPct, sdPct]) => ({ diffPct, sdPct, flights: 1 }));
    const one = combineFlights(run18.slice(3));
    expect(one.diffPct).toBeCloseTo(0.77, 5);
    expect(one.sdPct).toBeCloseTo(Math.hypot(0.37, VERIFY_FLIGHT_SD_PP), 5);
    expect(spreadWorse({ spreadPct: 3.7, beforeSpreadPct: 2.9, paired: one })).toBe(false);
    const all = combineFlights(run18);
    expect(all.flights).toBe(4);
    expect(all.diffPct).toBeCloseTo(-0.205, 3);
    expect(all.sdPct).toBeGreaterThan(0.6);
    expect(pairedText(all)).toBe("−0.2 ± " + all.sdPct.toFixed(1) + " pp · 4 flights");
  });

  it("takes a ring's radius as the median of its exposures and its error from their scatter", () => {
    const ring = (radiusPx: number) => ({ x: 0, y: 0, a: radiusPx * Math.SQRT2, b: radiusPx * Math.SQRT2, angleRad: 0, radiusPx });
    const r = verifyRing([14.2, 14.4, 13.8, 14.3, 19, 14.1].map(ring), 40);
    expect(r.radiusPx).toBeCloseTo(14.25, 5);
    expect(r.sdPx!).toBeGreaterThan(0);
    expect(r.sdPx!).toBeLessThan(0.2);
    expect(spreadSdPct([{ radiusPx: 14, sdPx: 0.1 }, { radiusPx: 14.5, sdPx: 0.1 }])).toBeCloseTo(100 * Math.hypot(0.1, 0.1) / 14.25, 5);
  });
});

describe("Zoom", () => {
  it("frames a window around a point and maps sensor points into it", () => {
    const zoom = zoomAround({ x: 100, y: 50 }, { x: 20, y: 5 }, 480, 360);
    expect(zoom.width / zoom.height).toBeCloseTo(4 / 3, 1);
    expect(zoomed(zoom, { x: 100, y: 50 }).x).toBeCloseTo(240, 0);
    expect(zoomed(zoom, { x: zoom.x, y: zoom.y })).toEqual({ x: 0, y: 0 });
  });
});

describe("Aim situation", () => {
  const view = (spot: { x: number; y: number } | null, rejection: AimView["rejection"] = null) =>
    ({ width: 100, height: 100, scale: 1, tolerancePx: null, spot, candidates: [], faint: null, level: null, edge: null,
      rejection, inside: !!spot, stable: 0 }) as AimView;
  it("names several LEDs whichever camera sees them", () => {
    expect(aimSituation({ views: { C: view({ x: 1, y: 1 }), L: view({ x: 1, y: 1 }, "multiple") } }, ["L"], true)).toBe("several-leds");
    expect(aimSituation({ views: { C: view(null, "multiple"), L: view({ x: 1, y: 1 }) } }, ["L"], true)).toBe("several-leds");
  });
  it("names a steady LED the flicker search cannot see", () => {
    expect(aimSituation({ views: { C: view(null, "none"), L: view({ x: 1, y: 1 }, "saturated") } }, ["L"], true)).toBe("not-flashing");
    expect(aimSituation({ views: { C: view(null, "busy"), L: view({ x: 1, y: 1 }) } }, ["L"], true)).toBeNull();
    expect(aimSituation({ views: { L: view({ x: 1, y: 1 }) } }, ["L"], false)).toBeNull();
  });
});

describe("Axes", () => {
  const base = { rest: { x: 100, y: 50 }, stepV: 0.25, amplitudeV: 0.5, expected: { x: { x: 1, y: 0 }, y: { x: 0, y: 1 } }, size };
  it("passes orthogonal steps in the expected directions with the box in frame", () => {
    const view = judgeAxes({ ...base, x: { x: 110, y: 50 }, y: { x: 100, y: 60 } });
    expect(view).toMatchObject({ verdict: "ok", angleDeg: 90, fitsAmplitudeV: null });
    expect(view.pxPerV.x).toEqual({ x: 40, y: 0 });
    expect(view.box).toHaveLength(4);
  });
  it("fails a missing step, a reversed axis, skewed axes and a box leaving the frame", () => {
    expect(judgeAxes({ ...base, x: null, y: { x: 100, y: 60 } }).verdict).toBe("missing");
    expect(judgeAxes({ ...base, x: { x: 90, y: 50 }, y: { x: 100, y: 60 } }).verdict).toBe("direction");
    expect(judgeAxes({ ...base, expected: null, x: { x: 110, y: 50 }, y: { x: 110, y: 52 } }).verdict).toBe("skew");
    const outside = judgeAxes({ ...base, x: { x: 110, y: 50 }, y: { x: 100, y: 75 } });
    expect(outside.verdict).toBe("outside");
    expect(outside.fitsAmplitudeV).toBe(0.45);
  });
});

describe("Scan and Verify", () => {
  it("names a short block by its dominant rejection", () => {
    const goals = { flashes: 48, rings: 3 };
    expect(cellReason({ flashes: 10, rings: 0, edge: 3, saturated: 9 }, goals)).toBe("saturated");
    expect(cellReason({ flashes: 10, rings: 0, edge: 9, saturated: 3 }, goals)).toBe("clipped");
    expect(cellReason({ flashes: 10, rings: 0, edge: 0, saturated: 0 }, goals)).toBe("few-flashes");
    expect(cellReason({ flashes: 48, rings: 1, edge: 0, saturated: 0 }, goals)).toBe("few-rings");
  });
  it("reads a traced circle's radius and judges the spread", () => {
    const circle = ellipseOf({ x: 0, y: 0, sxx: 50, syy: 50, sxy: 0 });
    expect(circle.radiusPx).toBeCloseTo(10);
    expect(circle.a).toBeCloseTo(10);
    const ring = (hz: number, r: number) => ({ ...circle, radiusPx: r, hz });
    expect(spreadPct([ring(10, 10), ring(40, 10.2), ring(80, 9.9)])).toBeCloseTo(2.97, 1);
    expect(judgeVerify([ring(10, 10), ring(40, 10.2), ring(80, 9.9)], [10, 40, 80], false)).toBe("ok");
    expect(judgeVerify([ring(10, 10), ring(40, 9), ring(80, 7)], [10, 40, 80], false)).toBe("spread");
    expect(judgeVerify([ring(10, 10)], [10, 40, 80], false)).toBe("missing");
    expect(judgeVerify([], [10, 40], true)).toBe("refused");
  });
});

describe("Thread load", () => {
  it("reads the calling thread's own CPU time, however much of it a busy machine leaves", () => {
    const cpuMs = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000; };
    const sample = threadLoadSampler();
    const from = cpuMs(), start = performance.now();
    while (cpuMs() - from < 60) { /* busy */ }
    const share = 100 * (cpuMs() - from) / (performance.now() - start);
    expect(Math.abs(sample() - share)).toBeLessThan(5);
    const slept = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
    expect(slept).toBe("timed-out");
    expect(sample()).toBeLessThan(20);
  });
});

describe("Ladder thumbnails", () => {
  it("crops the three streaks to the box their light shares and keeps one brightness scale", () => {
    const width = 60, height = 40;
    const streak = (half: number, peak: number) => {
      const raw = new Uint16Array(width * height).fill(100);
      for (let x = 30 - half; x <= 30 + half; x++) for (let y = 19; y <= 21; y++) raw[y * width + x] = 100 + peak;
      return raw;
    };
    const [lo, pk] = streakThumbs([streak(3, 400), streak(12, 400)], width, height);
    expect(lo.shape[1]).toBeLessThan(width);
    expect(lo.shape).toEqual(pk.shape);
    const lit = (m: typeof lo) => Array.from(m as Uint8Array).filter(v => v > 128).length;
    expect(lit(pk)).toBeGreaterThan(2 * lit(lo));
  });
});
