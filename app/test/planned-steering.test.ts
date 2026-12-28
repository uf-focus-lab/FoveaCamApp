// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// `plannedMap` against the native planner, on eyes with a pointing drift and a
// roll: it says which angles lie past the edge, and by how much.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Device } from "core/Controller";
import { open, type MirrorRecord, type Motion } from "core/Motion";
import Regression from "core/Regression";
import type { Point2d } from "core/Geometry";
import { motionCalibration, plannedMap, type SteeringFit } from "@lib/motion-calibration";
import { withoutDrift, type PointingDrift } from "@lib/pointing-drift";
import { ScriptedController } from "../../core/test/support/scripted-controller";

const KEYS = ["x", "y"] as (keyof Point2d)[];
const DRIFT: Record<"L" | "R", PointingDrift> = { L: { x: 0.004, y: -0.003, roll: 0.02 }, R: { x: -0.002, y: 0.001, roll: -0.02 } };
/** The mirror record's limit, V. */
const RANGE = 150;
/** One step of the DAC, V. */
const D = 1 / 163.8375;

/** A mildly nonlinear mirror of `gain` rad per volt. */
function fitted(gain: number): SteeringFit {
  const volts: Point2d[] = [], angles: Point2d[] = [];
  for (let x = -70; x <= 70; x += 10)
    for (let y = -70; y <= 70; y += 10) {
      volts.push({ x, y });
      angles.push({ x: gain * x + 4e-5 * y + 2e-7 * x * x + 1e-3, y: gain * y - 3e-5 * x + 1e-8 * x * x * y });
    }
  const fit = (a: Point2d[], b: Point2d[]) => new Regression<Point2d, Point2d>(KEYS, KEYS, { ply: [3, 2, 1, 0], log: [], exp: [] }).fit(a, b) as never;
  return { A2V: fit(angles, volts), V2A: fit(volts, angles) };
}

const steering = { L: fitted(1.1e-3), R: fitted(1.05e-3) };
const planned = { L: plannedMap(steering.L, DRIFT.L), R: plannedMap(steering.R, DRIFT.R) };
let controller: ScriptedController, device: Device, motion: Motion;
const axis = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
const record: MirrorRecord = { x: axis, y: axis, filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 }, voltageLimit: RANGE, slewVoltsPerMs: 8 };

describe.each(["baseline", "lifted"] as const)("in the %s profile", (profile) => {
  beforeAll(() => {
    controller = new ScriptedController();
    device = new Device(controller.path);
    motion = open(device);
    motion.setProfile(profile);
    motion.setCalibration(motionCalibration({ id: "rolled", steering, drift: DRIFT, baselineMm: 120, mirrorRecords: [record, record] }));
  });

  const TURN_BACK = 0.1;

  it.each(["L", "R"] as const)("flies eye %s at the edge for an angle past it, and says how far short", (lane) => {
    const zero = { x: 0, y: 0 }, far = motion.follow(lane, { volts: { x: 2 * RANGE, y: 0 } })[lane]!;
    const edge = 2 * RANGE - far.x;
    expect(far.y).toBe(0);
    expect(edge).toBeLessThan(RANGE);
    expect(edge).toBeGreaterThan(RANGE - TURN_BACK);
    let past = 0, rolledDiffers = 0;
    for (let i = 0; i < 360; i += 3)
      for (const part of [0.9, 0.9985, 1.0005, 1.1]) {
        // On the range's border, a square in volts, and to each side of it.
        const c = Math.cos((i * Math.PI) / 180), s = Math.sin((i * Math.PI) / 180), k = (part * RANGE) / Math.max(Math.abs(c), Math.abs(s));
        const angle = planned[lane].angle({ x: k * c, y: k * s });
        const over = (v: number) => Math.sign(v) * Math.max(0, Math.abs(v) - edge);
        const volts = planned[lane].volts(angle), rolled = steering[lane].A2V.predict(withoutDrift(angle, DRIFT[lane]));
        const short = motion.follow(lane, { angles: angle })[lane]!;
        for (const axis of KEYS) expect(Math.abs(short[axis] - over(volts[axis])), `${lane} ${i} deg ${part} ${axis}`).toBeLessThan(D);
        if (part < 0.99) expect(short).toEqual(zero);
        past += +(short.x !== 0 || short.y !== 0);
        rolledDiffers += +KEYS.some((axis) => Math.abs(over(rolled[axis]) - over(volts[axis])) > D);
      }
    expect(past).toBeGreaterThan(100);
    expect(rolledDiffers, "the map with the roll would be wrong here").toBeGreaterThan(0);
  });

  it("refuses a target that is not finite", () => {
    expect(() => motion.follow("L", { volts: { x: NaN, y: 0 } })).toThrow();
  });

  afterAll(() => {
    motion?.close();
    device?.close();
    controller?.close();
  });
});
