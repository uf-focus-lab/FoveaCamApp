// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Host calibration records → the motion thread's calibration: cubic eye
// models, the steering gain, mirror records with their bounds, and the ideal
// plant with the rig lag when no mirror profile qualifies.

import { describe, expect, it } from "vitest";
import {
  BESSEL_CORNER_PER_SETTING,
  eyeModelOf,
  identityCalibration,
  mirrorRecordOf,
  steeredAngle,
  motionCalibration,
  rawSteering,
  recordedCalibration,
  steeringGain,
  type FittedMap,
  type SteeringFit,
} from "@lib/motion-calibration";
import type { MirrorDynamicsProfile } from "@lib/mirror-dynamics";

const TERMS = ["x^3", "x^2*y", "x*y^2", "y^3", "x^2", "x*y", "y^2", "x", "y", "1"];

/** A linear fit `scale * v` written as a cubic. */
function linear(scale: Partial<Record<"x" | "y", number>>): FittedMap {
  const row = (s: number, at: number) => TERMS.map((_, i) => (i === at ? s : 0));
  const sx = scale.x ?? 1, sy = scale.y ?? 1;
  return {
    expansions: TERMS,
    parameters: { x: row(sx, 7), y: row(sy, 8) },
    predict: v => ({ x: sx * v.x, y: sy * v.y }),
  };
}

const fit = (gain: number): SteeringFit => ({
  V2A: linear({ x: gain, y: 2 * gain }),
  A2V: linear({ x: 1 / gain, y: 1 / (2 * gain) }),
});

const axis = {
  resonanceHz: 900,
  q: 4,
  resonanceBoundsHz: [850, 950] as const,
  qBounds: [3, 5] as const,
  delayUs: 20,
  timingUncertaintyUs: 30,
  residualRad: 1e-4,
};

const profile = {
  eyes: {
    L: { x: axis, y: { ...axis, resonanceHz: 800 } },
    R: { x: axis, y: axis },
  },
  limits: {
    voltageLimit: 85,
    maxSlewVoltsPerMs: 40,
    maxTimingErrorUs: 50,
    maxErrorRad: 1e-3,
    maxMechanicalTiltRad: 0.1,
    settlingUs: 2000,
  },
} as unknown as MirrorDynamicsProfile;

describe("motion calibration", () => {
  it("copies the cubic coefficients and the drift into an eye model", () => {
    const model = eyeModelOf(fit(0.01), { x: 0.5, y: -0.25 });
    expect(model.v2a.x[7]).toBe(0.01);
    expect(model.a2v.y[8]).toBe(50);
    expect(model.drift).toEqual({ x: 0.5, y: -0.25 });
  });

  it("refuses a fit that is not a full two-variable cubic", () => {
    const short: SteeringFit = { ...fit(1), V2A: { ...linear({}), expansions: ["x", "y", "1"] } };
    expect(() => eyeModelOf(short)).toThrow(/V2A is not a full cubic/);
  });

  it("measures rad per volt of each axis at rest", () => {
    expect(steeringGain(fit(0.01))).toEqual({ x: 0.01, y: 0.02 });
  });

  it("bounds a mirror record by the profile's fit bounds and timing uncertainty", () => {
    const record = mirrorRecordOf(profile, "L", { x: 0.01, y: 0.02 });
    expect(record.x).toEqual({
      resonanceHz: { value: 900, min: 850, max: 950 },
      q: { value: 4, min: 3, max: 5 },
      gainRadPerVolt: 0.01,
      delayUs: { value: 20, min: 0, max: 50 },
      tiltLimitRad: 0.1,
    });
    expect(record.y.resonanceHz).toMatchObject({ value: 800 });
    expect(record.y.gainRadPerVolt).toBe(0.02);
    expect(record.filter).toEqual({
      model: "bessel5",
      measuredHz: 120,
      profileHz: [120, 0],
      cornerPerSetting: BESSEL_CORNER_PER_SETTING,
    });
    expect(record.voltageLimit).toBe(85);
    expect(record.slewVoltsPerMs).toBe(40);
  });

  it("plans on mirror records when a profile qualifies", () => {
    const calibration = motionCalibration({
      id: "abc",
      steering: { L: fit(0.01), R: fit(0.02) },
      baselineMm: 120,
      mirror: profile,
    });
    expect(calibration.id).toBe("abc");
    expect(calibration.geometry).toEqual({ baselineMm: 120 });
    expect(calibration.mirror?.records[1].x.gainRadPerVolt).toBe(0.02);
  });

  it("leaves the plant to the nominal mirror without a profile", () => {
    const calibration = motionCalibration({
      id: "abc",
      steering: { L: fit(0.01), R: fit(0.01) },
      baselineMm: 120,
    });
    expect(calibration.mirror).toBeUndefined();
  });

  it("raw steering drops each eye's drift and keeps the fits and homographies", () => {
    const quadratic = { expansions: ["x^{2}", "x * y", "y^{2}", "x", "y", ""], parameters: Object.fromEntries(
      Array.from({ length: 9 }, (_, e) => [String(e), [0, 0, 0, 0, 0, e === 0 || e === 4 || e === 8 ? 1 : 0]])) };
    const calibration = motionCalibration({
      id: "abc",
      steering: { L: fit(0.01), R: fit(0.02) },
      drift: { L: { x: 1e-3, y: -2e-3 }, R: null },
      baselineMm: 120,
      homographies: { L: quadratic, R: quadratic },
    });
    const raw = rawSteering(calibration);
    expect(raw.id).toBe("abc/raw-steering");
    expect(raw.eyeModels).toMatchObject([{ drift: { x: 0, y: 0 } }, { drift: { x: 0, y: 0 } }]);
    expect(calibration.eyeModels![0]).toMatchObject({ drift: { x: 1e-3, y: -2e-3 } });
    expect(recordedCalibration(raw)?.left?.drift).toEqual({ x: 0, y: 0 });
  });

  it("drives raw volts before a steering fit exists", () => {
    expect(identityCalibration()).toEqual({ id: "identity", eyeModels: ["identity", "identity"] });
  });
});

it("steers to exactly the volts asked, where the way back through the angles misses them", () => {
  // Volts of an angle are a hundred times it; the fit the other way bends off with the angle.
  const map = {
    volts: ({ x, y }: { x: number; y: number }) => ({ x: x * 100, y: y * 100 }),
    angle: ({ x, y }: { x: number; y: number }) => ({ x: x * 0.0101 + 0.001, y: y * 0.0098 + x * 1e-4 }),
  };
  const volts = { x: 60, y: -40 }, back = map.volts(map.angle(volts)), at = map.volts(steeredAngle(map, volts));
  expect(Math.hypot(back.x - volts.x, back.y - volts.y)).toBeGreaterThan(0.5);
  expect(at).toEqual({ x: expect.closeTo(volts.x, 5), y: expect.closeTo(volts.y, 5) });
});
