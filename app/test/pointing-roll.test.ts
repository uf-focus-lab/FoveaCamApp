// The rigid turn of an eye through every host-side conversion, and its absence
// from what the motion kernel and the controller record take.
// spec: docs/spec/application/calibration.md#drift

import { describe, expect, it, vi } from "vitest";
import type { Point2d } from "core/Geometry";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { eyeModelOf } from "@lib/motion-calibration";
import { driftBetween, pointingOf, rollHomography, withDrift, withoutDrift, type PointingDrift } from "@lib/pointing-drift";

vi.mock("@orchestrator/registry", () => ({ acquireCamera: vi.fn() }));

const DRIFT = { x: 4e-3, y: -3e-3, roll: 12e-3 };
const RAWS: Point2d[] = [{ x: 0, y: 0 }, { x: 0.12, y: -0.1 }, { x: -0.13, y: 0.11 }, { x: 0.05, y: 0.09 }];
const close = (a: Point2d, b: Point2d, digits = 12) => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
};

describe("drift with a turn", () => {
  it("adds the pointing first, then turns the field about the straight-ahead ray", () => {
    for (const raw of RAWS) {
      const seen = withDrift(raw, DRIFT);
      expect(Math.tan(seen.x)).toBeCloseTo(Math.tan(raw.x + DRIFT.x) - DRIFT.roll * Math.tan(raw.y), 14);
      expect(Math.tan(seen.y)).toBeCloseTo(Math.tan(raw.y + DRIFT.y) + DRIFT.roll * Math.tan(raw.x), 14);
    }
  });

  it("undoes itself, and one marker finds the pointing beside a known turn", () => {
    for (const raw of RAWS) {
      const seen = withDrift(raw, DRIFT), found = driftBetween(seen, raw, DRIFT.roll);
      close(withoutDrift(seen, DRIFT), raw);
      close(found, DRIFT);
      expect(found.roll).toBe(DRIFT.roll);
    }
  });

  it("without a turn is the plain angle offset it always was", () => {
    expect(driftBetween({ x: 3, y: 4 }, { x: 1, y: 1 })).toEqual({ x: 2, y: 3 });
    close(withDrift(RAWS[1]!, { x: 1e-3, y: 2e-3 }), { x: RAWS[1]!.x + 1e-3, y: RAWS[1]!.y + 2e-3 });
    const h = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    expect(rollHomography(h, undefined, { x: 0, y: 0 })).toBe(h);
  });

  it("turns the fovea's image about where its center lies", () => {
    const h = [0.99, 0.05, 12, -0.04, 1.01, -7, 1e-6, -2e-6, 1], center = { x: 720, y: 540 };
    const map = (m: ArrayLike<number>, p: Point2d) => {
      const w = m[6]! * p.x + m[7]! * p.y + m[8]!;
      return { x: (m[0]! * p.x + m[1]! * p.y + m[2]!) / w, y: (m[3]! * p.x + m[4]! * p.y + m[5]!) / w };
    };
    const rolled = rollHomography(h, DRIFT.roll, center), pivot = map(h, center);
    close(map(rolled, center), pivot, 9);
    for (const p of [{ x: 0, y: 0 }, { x: 1440, y: 200 }]) {
      const before = map(h, p), after = map(rolled, p);
      close(after, { x: before.x - DRIFT.roll * (before.y - pivot.y), y: before.y + DRIFT.roll * (before.x - pivot.x) }, 6);
    }
  });
});

const linear = (k: number) => ({ predict: ({ x, y }: Point2d) => ({ x: x * k, y: y * k }) });
const H = { predict: () => Object.fromEntries([1, 0, 5, 0, 1, -3, 0, 0, 1].map((v, i) => [String(i), v])) };
const eye = { V2A: linear(0.001), A2V: linear(1000), A2H: H };
const inputs = (drift: PointingDrift, centers = true) => ({
  LE: eye, RE: eye, CI: { undistort: null }, config: { drift_l: drift, drift_r: null },
  ...(centers && { centers: { L: { x: 720, y: 540 }, R: { x: 720, y: 540 } } }),
}) as never;

describe("conversions with a turn", () => {
  it("volts and angles include it both ways", () => {
    const conv = useCoordinateConversions(inputs(DRIFT)), volts = { x: 90, y: -70 };
    close(conv.V2A.L(volts), withDrift({ x: 0.09, y: -0.07 }, DRIFT));
    close(conv.A2V.L(conv.V2A.L(volts)), volts, 9);
    close(conv.V2A.R(volts), { x: 0.09, y: -0.07 });
  });

  it("the homography of the turned eye alone turns", () => {
    const conv = useCoordinateConversions(inputs(DRIFT));
    expect(Array.from(conv.A2H.L({ x: 0, y: 0 }))[1]).toBeCloseTo(-DRIFT.roll, 12);
    expect(Array.from(conv.A2H.R({ x: 0, y: 0 }))).toEqual([1, 0, 5, 0, 1, -3, 0, 0, 1]);
  });

  it("refuses to guess the frame center", () => {
    expect(() => useCoordinateConversions(inputs(DRIFT, false)).A2H.L({ x: 0, y: 0 })).toThrow("frame size");
  });
});

describe("what does not know the turn", () => {
  it("the motion kernel gets the pointing alone", () => {
    const expansions = ["x^3", "x^2*y", "x*y^2", "y^3", "x^2", "x*y", "y^2", "x", "y", "1"];
    const map = { expansions, parameters: { x: Array(10).fill(1), y: Array(10).fill(1) }, predict: (v: Point2d) => v };
    expect(eyeModelOf({ A2V: map, V2A: map }, DRIFT).drift).toEqual({ x: DRIFT.x, y: DRIFT.y });
    expect(pointingOf(DRIFT)).toEqual({ x: DRIFT.x, y: DRIFT.y });
  });

  it("the controller's 32-bit pointing keeps the local turn, another pointing drops it", async () => {
    const { withLocalRoll } = await import("@orchestrator/calibration");
    const stored = { x: Math.fround(DRIFT.x), y: Math.fround(DRIFT.y) };
    expect(withLocalRoll(stored, DRIFT)).toEqual({ ...stored, roll: DRIFT.roll });
    expect(withLocalRoll({ x: 5e-3, y: DRIFT.y }, DRIFT)).toEqual({ x: 5e-3, y: DRIFT.y });
    expect(withLocalRoll(null, DRIFT)).toBeNull();
    expect(withLocalRoll(stored, null)).toBe(stored);
  });
});
