// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { assertCompensatedWithin } from "@modules/calibrate-dynamics/rig";
import { describe, expect, it } from "vitest";
import type { Visit } from "core/Motion";
import { assertWithinEnvelope, visitReach } from "@modules/calibrate-dynamics/rig";

const smear = (x: number, y: number, amp: number): Visit =>
  ({ target: { volts: { x, y } }, shape: { kind: "ring", periodUs: 20_000, ampRad: amp, ratio: 0, axisRad: 0 } });

describe("visitReach", () => {
  it("counts an x-only sweep against x alone", () => {
    expect(visitReach([smear(12.3, 13.9, 7.7)])).toBeCloseTo(20);
    expect(() => assertWithinEnvelope([smear(12.3, 13.9, 7.7)], 20)).not.toThrow();
  });

  it("refuses an x sweep past the limit and counts a full ring on both axes", () => {
    expect(() => assertWithinEnvelope([smear(12.3, 13.9, 7.8)], 20)).toThrow(/aim limit/);
    const ring: Visit = { target: { volts: { x: 1, y: 13.9 } }, shape: { kind: "ring", periodUs: 20_000, ampRad: 2 } };
    expect(visitReach([ring])).toBeCloseTo(15.9);
  });

  it("projects a rotated line onto both axes", () => {
    const line: Visit = { target: { volts: { x: 0, y: 0 } }, shape: { kind: "line", ampRad: 2, sweepUs: 10_000, axisRad: Math.PI / 2 } };
    expect(visitReach([line])).toBeCloseTo(2);
  });
});

describe("compensated drive room", () => {
  const flat = { resonanceHz: 5000, q: 1, delayUs: 0, filterCornerHz: 0 };
  it("refuses, before flying, a drive whose planned overshoot would cross the aim limit, naming the numbers", () => {
    expect(() => assertCompensatedWithin({ x: -17.7, y: 0 }, 2, 10, [flat], 20)).toThrow(/No room under the aim limit at 10 Hz: aim 17\.70 V/);
    expect(() => assertCompensatedWithin({ x: -16, y: 0 }, 2, 10, [flat], 20)).not.toThrow();
  });
});

