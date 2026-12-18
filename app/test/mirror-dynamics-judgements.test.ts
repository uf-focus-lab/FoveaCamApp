// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import type { Spot } from "@modules/calibrate-dynamics/analysis";
import {
  aimPassed, cellReason, ellipseOf, judgeAxes, judgePattern, judgeSight, judgeVerify, spreadPct, type PatternInput,
} from "@modules/calibrate-dynamics/procedure";

const size = { width: 200, height: 100, scale: 1 };

describe("Aim", () => {
  const spot = (x: number, y: number, rejection?: Spot["rejection"]): Spot => ({ x, y, peak: 900, rejection });
  const sight = (spots: Spot[], brightest = 900, brightestAt = spots[0] ?? { x: 30, y: 40 }) => ({ spots, brightest, brightestAt });
  it("passes a spot inside the ring after consecutive frames", () => {
    let view = judgeSight(sight([spot(102, 51)]), 400, size, 5);
    expect(view.inside).toBe(true);
    view = judgeSight(sight([spot(101, 50)]), 400, size, 5, view);
    view = judgeSight(sight([spot(101, 50)]), 400, size, 5, view);
    expect(view.stable).toBe(3);
    expect(aimPassed({ views: { L: view }, pose: null }, ["L"], false)).toBe(true);
    expect(aimPassed({ views: { L: view }, pose: null }, ["L"], true)).toBe(false);
  });
  it("names the detector's rejection and keeps its evidence", () => {
    expect(judgeSight(sight([spot(150, 50)]), 400, size, 5)).toMatchObject({ inside: false, rejection: null });
    expect(judgeSight(sight([], 50), 400, size, 5)).toMatchObject({ rejection: "none", brightest: null });
    expect(judgeSight(sight([], 200), 400, size, 5)).toMatchObject({ rejection: "dim", brightest: { x: 30, y: 40 } });
    expect(judgeSight(sight([spot(100, 50, "saturated")], 4095), 400, size, 5)).toMatchObject({ rejection: "saturated",
      spot: { x: 100, y: 50 } });
    const multiple = judgeSight(sight([spot(100, 50), spot(20, 20)]), 400, size, 5);
    expect(multiple).toMatchObject({ rejection: "multiple", spot: null });
    expect(multiple.candidates).toEqual([{ x: 100, y: 50 }, { x: 20, y: 20 }]);
    expect(judgeSight(sight([spot(0, 50, "edge")]), 400, size, 5)).toMatchObject({ rejection: "edge", edge: "left" });
    expect(judgeSight(sight([spot(120, 99, "edge")]), 400, size, 5).edge).toBe("bottom");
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
