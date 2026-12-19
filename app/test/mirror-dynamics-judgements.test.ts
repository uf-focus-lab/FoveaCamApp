// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import type { Spot } from "@modules/calibrate-dynamics/analysis";
import {
  aimPassed, aimSituation, cellReason, ellipseOf, judgeAxes, judgePattern, judgeSight, judgeVerify, measuredDuty, spreadPct,
  zoomAround, zoomed, type AimView, type PatternInput,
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
  it("counts spots clipped by the frame edge as LEDs only when nothing else is lit", () => {
    const row = [spot(20, 0, "edge"), spot(60, 0, "edge"), spot(140, 0, "edge")];
    expect(judgeSight(sight([...row, spot(100, 50)]), 4095, size, 5)).toMatchObject({ rejection: null, spot: { x: 100, y: 50 } });
    expect(judgeSight(sight(row), 4095, size, 5)).toMatchObject({ rejection: "none", spot: null, candidates: [] });
    const two = judgeSight(sight([...row, spot(100, 50), spot(40, 60)]), 4095, size, 5);
    expect(two).toMatchObject({ rejection: "multiple" });
    expect(two.candidates).toEqual([{ x: 100, y: 50 }, { x: 40, y: 60 }]);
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

  it("matches every dot under its tick", () => {
    const view = judgePattern(input(pulses(1000)));
    expect(view).toMatchObject({ verdict: "ok", matched: 8, expected: 8 });
    expect(view.measuredHz!).toBeCloseTo(1000, 0);
    expect(view.ticks).toHaveLength(8);
  });
  it("distinguishes off-comb, long dots, a continuous line, missing dots and clipping", () => {
    expect(judgePattern(input(pulses(1000 / 0.9))).verdict).toBe("off-comb");
    expect(judgePattern(input(pulses(1000, 0.3 * 7.5)))).toMatchObject({ verdict: "long-dots" });
    expect(judgePattern(input([dot(4000, 55)])).verdict).toBe("continuous");
    expect(judgePattern(input(pulses(1000).filter((_, k) => k !== 3 && k !== 4))).verdict).toBe("missing");
    expect(judgePattern(input([...pulses(1000).slice(1), dot(500, 0, "saturated")])).verdict).toBe("saturated");
    expect(judgePattern(input([...pulses(1000).slice(1), dot(500, 0, "edge")])).verdict).toBe("clipped");
  });
  it("reports a locked pulse clock and the sweep gain the smear implies", () => {
    // The mirror swung 2 % short of the model: the smear alone reads 2 % fast.
    const view = judgePattern({ ...input(pulses(1000 / 1.02)), clockHz: 1000.01 });
    expect(view.verdict).toBe("ok");
    expect(view.smearHz!).toBeCloseTo(1020, 0);
    expect(view.measuredHz).toBe(1000.01);
    expect(view.sweepGain!.measured!).toBeCloseTo(1000.01 / 1020, 3);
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
