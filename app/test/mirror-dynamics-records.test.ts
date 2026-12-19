// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import type { Bounded, MirrorRecord } from "core/Motion";
import { classifyAxis, compareRecords, recordToVerify, recordToWrite, unresolvedAxes } from "@modules/calibrate-dynamics/records";

const axis = (resonanceHz: Bounded, tiltLimitRad = 0.1) => ({ resonanceHz, q: { value: 15, min: 14, max: 16 },
  gainRadPerVolt: 0.002, delayUs: { value: 50, min: 40, max: 60 }, tiltLimitRad });
const record = (x: Bounded, y: Bounded, extra: Partial<MirrorRecord> = {}): MirrorRecord => ({
  x: axis(x), y: axis(y), filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0] },
  voltageLimit: 170, slewVoltsPerMs: 100, ...extra });

describe("mirror record comparison", () => {
  it("names each of the six verdicts", () => {
    expect(classifyAxis(null, { value: 320, min: 300, max: 340 }).verdict).toBe("none");
    expect(classifyAxis({ value: 412, min: 400, max: 425 }, { value: 318, min: 300, max: 340 }).verdict).toBe("conflicts");
    expect(classifyAxis({ value: 320, min: 300, max: 340 }, { value: 400, min: 150, max: 900 }).verdict).toBe("check");
    expect(classifyAxis({ value: 320, min: 300, max: 340 }, { value: 400, min: 150, max: 1500 }).verdict).toBe("no-evidence");
    expect(classifyAxis({ value: 320, min: 300, max: 340 }, { value: 322, min: 310, max: 330 }).verdict).toBe("refines");
    expect(classifyAxis({ value: 320, min: 310, max: 330 }, { value: 318, min: 300, max: 340 }).verdict).toBe("consistent");
  });

  it("reads a Quick fit far past its band as no evidence, never a conflict; a bare stored number as consistent", () => {
    expect(classifyAxis(320, { value: 340, min: 150, max: 1500 }).verdict).toBe("no-evidence");
    expect(classifyAxis(319.6, { value: 695, min: 321, max: 1500 }, 80).verdict).toBe("no-evidence");
    expect(classifyAxis(319.6, { value: 330, min: 310, max: 350 }, 80).verdict).toBe("no-evidence");
    expect(classifyAxis(319.6, { value: 330, min: 310, max: 350 }, 160).verdict).toBe("consistent");
    expect(classifyAxis(320, { value: 321, min: 315, max: 330 }).verdict).toBe("consistent");
  });

  it("writes nothing when every axis keeps the stored record", () => {
    const stored = record({ value: 320, min: 300, max: 340 }, { value: 318, min: 300, max: 340 });
    const measured = record({ value: 400, min: 150, max: 1500 }, { value: 330, min: 290, max: 360 });
    const comparison = compareRecords(stored, measured);
    expect([comparison.x.verdict, comparison.y.verdict]).toEqual(["no-evidence", "consistent"]);
    expect(recordToWrite(stored, measured, comparison)).toBeNull();
    expect(recordToVerify(stored, measured, comparison)).toBe(stored);
  });

  it("writes a refining axis whole, keeps the other and the stored limits", () => {
    const stored = record({ value: 320, min: 300, max: 340 }, { value: 318, min: 300, max: 340 }, { voltageLimit: 150 });
    stored.x.tiltLimitRad = 0.08;
    const measured = record({ value: 322, min: 310, max: 330 }, { value: 330, min: 250, max: 400 });
    const written = recordToWrite(stored, measured, compareRecords(stored, measured))!;
    expect(written.x.resonanceHz).toEqual({ value: 322, min: 310, max: 330 });
    expect(written.x.tiltLimitRad).toBe(0.08);
    expect(written.y).toBe(stored.y);
    expect(written.voltageLimit).toBe(150);
  });

  it("holds a conflict until the operator keeps or replaces it, never blending", () => {
    const stored = record({ value: 320, min: 300, max: 340 }, { value: 412, min: 334, max: 585 });
    const measured = record({ value: 321, min: 300, max: 340 }, { value: 318, min: 310, max: 326 });
    const comparison = compareRecords(stored, measured);
    expect(comparison.y.verdict).toBe("conflicts");
    expect(unresolvedAxes(comparison)).toEqual(["y"]);
    expect(unresolvedAxes(comparison, { y: "keep" })).toEqual([]);
    expect(recordToWrite(stored, measured, comparison, { y: "keep" })).toBeNull();
    const replaced = recordToWrite(stored, measured, comparison, { y: "replace" })!;
    expect(replaced.y.resonanceHz).toEqual({ value: 318, min: 310, max: 326 });
    expect(replaced.x).toBe(stored.x);
    const verified = recordToVerify(stored, measured, comparison);
    expect(verified.y.resonanceHz).toEqual({ value: 318, min: 310, max: 326 });
    expect(verified.x).toBe(stored.x);
  });

  it("writes the measurement whole when nothing is stored", () => {
    const measured = record({ value: 322, min: 310, max: 330 }, { value: 318, min: 300, max: 340 });
    expect(recordToWrite(null, measured, compareRecords(null, measured))).toBe(measured);
  });
});
