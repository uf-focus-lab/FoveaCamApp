// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Scan-pattern geometry (spec docs/spec/application/mirror-link.md §scan-patterns):
// the ring offset, the exposure phase shift, window clamping and the per-eye
// composition — the vertical shift is the fixation model's own toe parameter
// and a zero offset reduces to plain `inverseTriangulate`.

import { describe, expect, it } from "vitest";
import {
  clampWindow,
  normalizeAxisDeg,
  patternOffset,
  phaseShiftUs,
  sameWindowValue,
  scanAngles,
  SCAN_AMP_RANGE,
  SCAN_AXIS_RANGE,
  SCAN_HZ_RANGE,
  SCAN_PHASE_RANGE,
  SCAN_RATIO_RANGE,
  SHIFT_RANGE_DEG,
  WINDOW_MAX,
  WINDOW_MIN,
} from "@modules/mirror-link/scan";
import { VSHIFT_LIMIT_DEG } from "@lib/vergence/tuning";
import { inverseTriangulate } from "@lib/stereo";
import type { Point2d } from "core/Geometry";

const DEG = Math.PI / 180;
const radius = (p: Point2d) => Math.hypot(p.x, p.y);
const A0: Point2d = { x: 0.03, y: -0.02 };
const close = (a: Point2d, b: Point2d, digits = 12) => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
};

/** The OLD circle (the pre-pattern `scanOffset`), for the ratio-1 regression. */
const oldCircle = (phase: number, ampDeg: number): Point2d => ({
  x: ampDeg * DEG * Math.cos(2 * Math.PI * phase),
  y: ampDeg * DEG * Math.sin(2 * Math.PI * phase),
});


describe("patternOffset — ellipse", () => {
  it("reproduces the old circle at ratio 1, axis 0", () => {
    for (const p of [0, 0.1, 0.25, 0.5, 0.77])
      close(patternOffset("ellipse", p, 0, 0.75, 1), oldCircle(p, 0.75));
  });

  it("traces a circle of RADIUS amp at ratio 1 for ANY axis", () => {
    for (const axis of [0, 33, -120, 180])
      for (const p of [0, 0.13, 0.5, 0.9])
        expect(radius(patternOffset("ellipse", p, axis, 0.75, 1))).toBeCloseTo(
          0.75 * DEG,
          12,
        );
  });

  it("collapses to a LINE along the axis at ratio 0", () => {
    const axis = 30;
    const dir = { x: Math.cos(axis * DEG), y: Math.sin(axis * DEG) };
    for (const p of [0, 0.1, 0.3, 0.6, 0.85]) {
      const o = patternOffset("ellipse", p, axis, 1, 0);
      // Perpendicular component vanishes; along-axis is a cos(2πφ).
      expect(o.x * -dir.y + o.y * dir.x).toBeCloseTo(0, 12);
      expect(o.x * dir.x + o.y * dir.y).toBeCloseTo(
        DEG * Math.cos(2 * Math.PI * p),
        12,
      );
    }
  });

  it("scales the minor axis by the ratio", () => {
    const q = patternOffset("ellipse", 0.25, 0, 1, 0.4); // quarter turn → minor axis
    close(q, { x: 0, y: 0.4 * DEG });
    expect(patternOffset("ellipse", 0, 0, 1, 0.4).x).toBeCloseTo(DEG, 12);
  });

  it("rotates the whole ellipse counter-clockwise by the axis (+x → +y)", () => {
    const r = patternOffset("ellipse", 0, 90, 1, 0.5); // major end at +y
    close(r, { x: 0, y: DEG });
    const m = patternOffset("ellipse", 0.25, 90, 1, 0.5); // minor end at −x
    close(m, { x: -0.5 * DEG, y: 0 });
  });

  it("clamps an out-of-range ratio and degenerates at zero amplitude", () => {
    close(
      patternOffset("ellipse", 0.25, 0, 1, 3),
      patternOffset("ellipse", 0.25, 0, 1, 1),
    );
    expect(patternOffset("ellipse", 0.3, 40, 0, 1)).toEqual({ x: 0, y: 0 });
    expect(patternOffset("triangle", 0.3, 40, 0, 1)).toEqual({ x: 0, y: 0 });
  });
});


describe("schedule phase", () => {
  it("wraps a period delay: 2π ≡ 0, non-finite → 0", () => {
    const P = 200_000;
    expect(phaseShiftUs(P, Math.PI)).toBe(P / 2);
    expect(phaseShiftUs(P, Math.PI / 2)).toBe(P / 4);
    expect(phaseShiftUs(P, 2 * Math.PI)).toBe(0);
    expect(phaseShiftUs(P, NaN)).toBe(0);
    expect(SCAN_PHASE_RANGE).toEqual({ min: 0, max: 2 * Math.PI });
  });
});

describe("clampWindow", () => {
  it("keeps a valid window untouched", () => {
    expect(clampWindow([0.1, 0.8])).toEqual([0.1, 0.8]);
    expect(clampWindow([0, WINDOW_MAX])).toEqual([0, WINDOW_MAX]);
  });

  it("caps at WINDOW_MAX and floors at 0", () => {
    expect(clampWindow([-0.2, 1.5])).toEqual([0, WINDOW_MAX]);
  });

  it("swaps an inverted pair", () => {
    expect(clampWindow([0.7, 0.2])).toEqual([0.2, 0.7]);
  });

  it("enforces the minimum length (grows the end, or the start at the cap)", () => {
    const [a, b] = clampWindow([0.4, 0.401]);
    expect(a).toBe(0.4);
    expect(b - a).toBeCloseTo(WINDOW_MIN, 12);
    const [c, d] = clampWindow([1, 1]);
    expect(d).toBe(WINDOW_MAX);
    expect(d - c).toBeCloseTo(WINDOW_MIN, 12);
    expect(c).toBeGreaterThanOrEqual(0);
  });

  it("falls back on non-finite ends", () => {
    expect(clampWindow([NaN, NaN])).toEqual([0, WINDOW_MAX]);
  });

  it("is float-safe on every 0.005-grid position: passes its own check, idempotent", () => {
    const n = Math.round(WINDOW_MAX / WINDOW_MIN);
    for (let k = 0; k <= n; k++) {
      const a = Number((k * WINDOW_MIN).toPrecision(12));
      // A zero-length window, and the grid neighbour the pane would produce.
      for (const w of [
        [a, a],
        [a, Number((a + WINDOW_MIN).toPrecision(12))],
      ] as [number, number][]) {
        const c = clampWindow(w);
        expect(c[1] - c[0]).toBeGreaterThanOrEqual(WINDOW_MIN);
        expect(c[0]).toBeGreaterThanOrEqual(0);
        expect(c[1]).toBeLessThanOrEqual(WINDOW_MAX);
        // Clamping the clamp changes nothing, and the result is the input up
        // to float noise wherever the input was already a valid grid window.
        expect(clampWindow(c)).toEqual(c);
        if (w[1] - w[0] > WINDOW_MIN / 2 && w[1] <= WINDOW_MAX)
          expect(sameWindowValue(c, w)).toBe(true);
      }
    }
  });

  it("sameWindowValue tolerates float noise, not a step", () => {
    expect(sameWindowValue([0.1, 0.105], [0.1, 0.1 + 0.005])).toBe(true);
    expect(sameWindowValue([0.1, 0.105], [0.1, 0.11])).toBe(false);
    expect(sameWindowValue([0.1, 0.105], [0.1])).toBe(false);
    expect(sameWindowValue(null, [0.1, 0.105])).toBe(false);
  });
});


describe("main axis", () => {
  it("normalizes into (-180, 180]", () => {
    expect(normalizeAxisDeg(180)).toBe(180);
    expect(normalizeAxisDeg(-180)).toBe(180);
    expect(normalizeAxisDeg(270)).toBe(-90);
    expect(normalizeAxisDeg(-450)).toBe(-90);
    expect(normalizeAxisDeg(NaN)).toBe(0);
  });

});

describe("scanAngles", () => {
  it("reduces to inverseTriangulate with a zero offset", () => {
    const baseline = 200;
    for (const z of [Infinity, 1500]) {
      expect(scanAngles(A0, { x: 0, y: 0 }, baseline, z)).toEqual(
        inverseTriangulate(A0, baseline, z),
      );
      expect(scanAngles(A0, { x: 0, y: 0 }, baseline, z, 0.01)).toEqual(
        inverseTriangulate(A0, baseline, z, 0.01),
      );
    }
  });

  it("applies the vertical shift as a TOE: +s raises L, lowers R", () => {
    const shift = 0.004;
    const base = scanAngles(A0, { x: 0, y: 0 }, 200, 1500);
    const toed = scanAngles(A0, { x: 0, y: 0 }, 200, 1500, shift);
    expect(toed.l.y - base.l.y).toBeCloseTo(shift, 12);
    expect(toed.r.y - base.r.y).toBeCloseTo(-shift, 12);
    expect(toed.l.x).toBeCloseTo(base.l.x, 12);
    expect(toed.r.x).toBeCloseTo(base.r.x, 12);
  });

  it("moves BOTH eyes onto the offset center (the pattern is one scene path)", () => {
    const offset = patternOffset("ellipse", 0, 0, 1, 1);
    const moved = scanAngles(A0, offset, 200, Infinity);
    const expected = inverseTriangulate(
      { x: A0.x + offset.x, y: A0.y + offset.y },
      200,
      Infinity,
    );
    expect(moved).toEqual(expected);
  });

  it("keeps the shift independent of the offset (it toes the path, never reshapes it)", () => {
    const shift = 0.003;
    for (const p of [0, 0.25, 0.6]) {
      const offset = patternOffset("triangle", p, 30, 0.5, 1);
      const withShift = scanAngles(A0, offset, 200, 1500, shift);
      const without = scanAngles(A0, offset, 200, 1500);
      expect(withShift.l.y - without.l.y).toBeCloseTo(shift, 12);
      expect(withShift.r.y - without.r.y).toBeCloseTo(-shift, 12);
    }
  });
});


describe("shared ranges", () => {
  it("pin the UI/session/test contract", () => {
    expect(SCAN_HZ_RANGE.min).toBe(1);
    expect(SCAN_HZ_RANGE.max).toBeGreaterThan(100);
    expect(SCAN_AMP_RANGE).toEqual({ min: 0, max: 2 });
    expect(SCAN_AXIS_RANGE).toEqual({ min: -180, max: 180 });
    expect(SCAN_RATIO_RANGE).toEqual({ min: 0, max: 1 });
    expect(WINDOW_MAX).toBe(1);
    expect(WINDOW_MIN).toBeGreaterThan(0);
    // The shift slider IS the vergence loop's `v_shift` DOF — its range is
    // that controller's saturation limit.
    expect(SHIFT_RANGE_DEG).toEqual({
      min: -VSHIFT_LIMIT_DEG,
      max: VSHIFT_LIMIT_DEG,
    });
  });
});

