// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import type { Bounded, MirrorAxis, MirrorRecord } from "core/Motion";
import { classifyAxis, compareRecords, paramGaps, recordToVerify, recordToWrite, unresolvedAxes }
  from "@modules/calibrate-dynamics/records";

const axis = (resonanceHz: Bounded, extra: Partial<MirrorAxis> = {}): MirrorAxis => ({ resonanceHz, q: { value: 15, min: 14, max: 16 },
  gainRadPerVolt: { value: 0.002, min: 0.00198, max: 0.00202 }, delayUs: { value: 50, min: 40, max: 60 }, tiltLimitRad: 0.1, ...extra });
const record = (x: Bounded, y: Bounded, extra: Partial<MirrorRecord> = {}): MirrorRecord => ({
  x: axis(x), y: axis(y), filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0] },
  voltageLimit: 170, slewVoltsPerMs: 100, ...extra });
const verdict = (stored: Bounded | null, measured: Bounded, band: number | null = null) =>
  classifyAxis(stored === null ? null : axis(stored), axis(measured), band).verdict;

describe("mirror record comparison", () => {
  it("keeps the stored axis whose ladder failed and flies and writes only the other", () => {
    const stored = record({ value: 328.7, min: 328.4, max: 329 }, { value: 327.3, min: 327, max: 327.6 });
    // The failed axis carries the stored values in the measured record; Y is measured.
    const measured = record({ value: 328.7, min: 328.4, max: 329 }, { value: 327.2, min: 327.1, max: 327.4 });
    const axes = compareRecords(stored, measured, {}, { x: "χ²/dof 32: no resonance fits these tones" });
    expect(axes.x).toMatchObject({ verdict: "failed", failed: expect.stringMatching(/χ²/) });
    expect(axes.y.verdict).toBe("refines");
    expect(unresolvedAxes(axes)).toEqual([]);
    for (const next of [recordToVerify(stored, measured, axes), recordToWrite(stored, measured, axes)!]) {
      expect(next.x).toEqual(stored.x);
      expect(next.y.resonanceHz).toEqual(measured.y.resonanceHz);
    }
  });

  it("names each of the six verdicts", () => {
    expect(verdict(null, { value: 320, min: 300, max: 340 })).toBe("none");
    expect(verdict({ value: 412, min: 400, max: 425 }, { value: 318, min: 312, max: 324 })).toBe("conflicts");
    expect(verdict({ value: 320, min: 300, max: 340 }, { value: 400, min: 150, max: 1500 })).toBe("no-evidence");
    expect(verdict({ value: 320, min: 300, max: 340 }, { value: 322, min: 316, max: 328 })).toBe("refines");
    expect(verdict({ value: 320, min: 316, max: 324 }, { value: 318, min: 312, max: 324 })).toBe("consistent");
    expect(verdict({ value: 320, min: 316, max: 324 }, { value: 330, min: 300, max: 360 })).toBe("unconfirmed");
  });

  it("cannot confirm a stored f₀ 26% off with a [279, 415] Hz interval", () => {
    expect(verdict(412, { value: 330, min: 279, max: 415 }, 160)).toBe("unconfirmed");
    expect(verdict(412, { value: 330, min: 323, max: 337 }, 160)).toBe("conflicts");
  });

  it("reads a Quick fit far past its band as no evidence, never a conflict", () => {
    expect(verdict(319.6, { value: 695, min: 321, max: 1500 }, 80)).toBe("no-evidence");
    expect(verdict(319.6, { value: 330, min: 310, max: 350 }, 80)).toBe("no-evidence");
    expect(verdict(320, { value: 321, min: 316, max: 326 }, 160)).toBe("consistent");
  });

  it("names every parameter pinned at a search edge or without an interval", () => {
    const gaps = paramGaps(axis({ value: 330, min: 279, max: 415 }, { q: { value: 100, min: 11.7, max: 100 },
      delayUs: { value: 0, min: 0, max: 30 }, gainRadPerVolt: 0.002 }));
    expect(Object.keys(gaps).sort()).toEqual(["delayUs", "gainRadPerVolt", "q"]);
    expect(Object.keys(paramGaps(axis({ value: 330, min: 323, max: 337 })))).toEqual([]);
  });

  it("writes nothing when every axis keeps the stored record", () => {
    const stored = record({ value: 320, min: 300, max: 340 }, { value: 318, min: 300, max: 340 });
    const measured = record({ value: 400, min: 150, max: 1500 }, { value: 318, min: 312, max: 324 });
    const comparison = compareRecords(stored, measured);
    expect([comparison.x.verdict, comparison.y.verdict]).toEqual(["no-evidence", "refines"]);
    const kept = record({ value: 400, min: 150, max: 1500 }, { value: 330, min: 290, max: 360 });
    const keptComparison = compareRecords(stored, kept);
    expect([keptComparison.x.verdict, keptComparison.y.verdict]).toEqual(["no-evidence", "unconfirmed"]);
    expect(recordToWrite(stored, kept, keptComparison)).toBeNull();
    expect(recordToVerify(stored, kept, keptComparison)).toBe(stored);
  });

  it("writes a refining axis's measured parameters, keeps the other axis and the stored limits", () => {
    const stored = record({ value: 320, min: 300, max: 340 }, { value: 318, min: 300, max: 340 }, { voltageLimit: 150 });
    stored.x.tiltLimitRad = 0.08;
    const measured = record({ value: 322, min: 316, max: 328 }, { value: 330, min: 250, max: 400 });
    const written = recordToWrite(stored, measured, compareRecords(stored, measured))!;
    expect(written.x.resonanceHz).toEqual({ value: 322, min: 316, max: 328 });
    expect(written.x.tiltLimitRad).toBe(0.08);
    expect(written.y).toBe(stored.y);
    expect(written.voltageLimit).toBe(150);
  });

  it("replaces only the parameters that are measurements: an edge Q, a zero delay and a point gain stay stored", () => {
    const stored = record({ value: 320, min: 316, max: 324 }, { value: 412, min: 405, max: 420 });
    const measured = record({ value: 321, min: 316, max: 326 }, { value: 330, min: 323, max: 337 });
    measured.y = { ...measured.y, q: { value: 100, min: 11.7, max: 100 }, delayUs: { value: 0, min: 0, max: 0 }, gainRadPerVolt: 0.0021 };
    const comparison = compareRecords(stored, measured);
    expect(comparison.y.verdict).toBe("conflicts");
    expect(unresolvedAxes(comparison)).toEqual(["y"]);
    expect(recordToWrite(stored, measured, comparison, { y: "keep" })).toBeNull();
    const replaced = recordToWrite(stored, measured, comparison, { y: "replace" })!;
    expect(replaced.y.resonanceHz).toEqual({ value: 330, min: 323, max: 337 });
    expect(replaced.y.q).toEqual(stored.y.q);
    expect(replaced.y.delayUs).toEqual(stored.y.delayUs);
    expect(replaced.y.gainRadPerVolt).toEqual(stored.y.gainRadPerVolt);
    expect(replaced.x).toBe(stored.x);
    const verified = recordToVerify(stored, measured, comparison)!;
    expect(verified.y.resonanceHz).toEqual({ value: 330, min: 323, max: 337 });
    expect(verified.y.q).toEqual(stored.y.q);
  });

  it("writes the measurement whole when nothing is stored, the nominal mirror for what it did not measure", () => {
    const measured = record({ value: 322, min: 316, max: 328 }, { value: 318, min: 312, max: 324 });
    expect(recordToWrite(null, measured, compareRecords(null, measured))).toBe(measured);
    const pinned = record({ value: 322, min: 316, max: 328 }, { value: 318, min: 312, max: 324 });
    pinned.y.q = { value: 100, min: 20, max: 100 };
    const comparison = compareRecords(null, pinned);
    const written = recordToWrite(null, pinned, comparison)!;
    expect(written.y.q).toBe(13);
    expect(written.y.resonanceHz).toEqual(pinned.y.resonanceHz);
    expect(written.x).toEqual(pinned.x);
  });
});
