// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// `plannedMap` against the native planner, on eyes with a pointing drift and a
// roll: it says which angles the planner refuses, and where it puts the mirror.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { open, type MirrorRecord, type Motion } from "core/Motion";
import Regression from "core/Regression";
import type { Point2d } from "core/Geometry";
import { motionCalibration, plannedMap, type SteeringFit } from "@lib/motion-calibration";
import { withoutDrift, type PointingDrift } from "@lib/pointing-drift";
import { EDGE_SHARE } from "@lib/mirror-refusal";
import { withinReach } from "@modules/manual-control/split";
import { MotionController } from "../../core/test/support/motion-controller";

const KEYS = ["x", "y"] as (keyof Point2d)[];
const DRIFT: Record<"L" | "R", PointingDrift> = { L: { x: 0.004, y: -0.003, roll: 0.02 }, R: { x: -0.002, y: 0.001, roll: -0.02 } };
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
let fake: MotionController, device: Device, motion: Motion, range: number[];
/** The controller grants the lifted profile only with mirror records. */
const axis = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
const record: MirrorRecord = { x: axis, y: axis, filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 }, voltageLimit: 150, slewVoltsPerMs: 8 };

describe.each(["baseline", "lifted"] as const)("in the %s profile", (profile) => {
  beforeAll(async () => {
    fake = await MotionController.start({ grantLifted: true });
    device = new Device(fake.path);
    await device.verifyVersion();
    expect((await device.enable({ profile })).profile).toBe(profile);
    motion = open(device);
    motion.setProfile(profile);
    motion.setCalibration(motionCalibration({ id: "rolled", steering, drift: DRIFT, baselineMm: 120, mirrorRecords: [record, record] }));
    await vi.waitFor(() => expect(motion.probe().lanes.every((lane) => Math.abs(lane.limits.rangeVolts - 150) < 0.01)).toBe(true));
    range = motion.probe().lanes.map((lane) => lane.limits.rangeVolts);
  });

  it("says where the planner puts the mirror", async () => {
    const angle = { x: 0.03, y: -0.02 };
    motion.follow("both", { angles: [angle, angle] });
    const want = { left: planned.L.volts(angle), right: planned.R.volts(angle) };
    await expect.poll(() => {
      const pose = motion.poseAt(steadyNowNs());
      return Math.max(...(["left", "right"] as const).map((side) => Math.hypot(pose![side]!.volts.x - want[side].x, pose![side]!.volts.y - want[side].y)));
    }, { timeout: 5000 }).toBeLessThan(2 * D);
  });

  it("moves an eye to the edge of its range as fast as anywhere", async () => {
    const at = () => motion.poseAt(steadyNowNs())!.left!.volts.x;
    motion.follow("L", { volts: { x: 0, y: 0 } });
    await expect.poll(() => Math.abs(at()), { timeout: 5000 }).toBeLessThan(2 * D);
    const past = { x: planned.L.angle({ x: 2 * range[0]!, y: 0 }).x, y: 0 };
    const edge = withinReach({ l: past, r: { x: 0, y: 0 } }, { l: null, r: null }, planned, { L: range[0], R: range[1] }).held.l!;
    motion.follow("L", { volts: edge });
    // The planner's longest move takes 2 s.
    await expect.poll(() => Math.abs(at() - edge.x), { timeout: 1000, interval: 10 }).toBeLessThan(2 * D);
  });

  const refused = (lane: "L" | "R", target: Parameters<Motion["follow"]>[1]) => {
    try {
      motion.follow(lane, target);
      return null;
    } catch (error) {
      return (error as { code: string }).code;
    }
  };

  it.each([["L", 0], ["R", 1]] as const)("says which angles of eye %s the planner refuses", (lane, of) => {
    let past = 0, rolledDiffers = 0;
    for (let i = 0; i < 360; i += 3)
      for (const part of [0.9, 0.9995, 1.0005, 1.1]) {
        // On the range's border, a square in volts, and just beside it.
        const c = Math.cos((i * Math.PI) / 180), s = Math.sin((i * Math.PI) / 180), k = (part * range[of]!) / Math.max(Math.abs(c), Math.abs(s));
        const angle = planned[lane].angle({ x: k * c, y: k * s });
        const most = (v: Point2d) => Math.max(Math.abs(v.x), Math.abs(v.y)), over = (v: Point2d) => most(v) - range[of]!;
        const by = over(planned[lane].volts(angle));
        if (Math.abs(by) < D) continue;
        past += +(by > 0);
        expect(refused(lane, { angles: angle }), `${lane} ${i} deg by ${by} V`).toBe(by > 0 ? "Range" : null);
        rolledDiffers += +(over(steering[lane].A2V.predict(withoutDrift(angle, DRIFT[lane]))) > 0 !== by > 0);
        const { held } = withinReach({ l: angle, r: angle }, { l: null, r: null }, planned, { L: range[0], R: range[1] });
        const edge = held[lane === "L" ? "l" : "r"];
        expect(!!edge).toBe(most(planned[lane].volts(angle)) > EDGE_SHARE * range[of]!);
        if (edge) expect(refused(lane, { volts: edge }), `${lane} ${i} deg at the edge`).toBeNull();
      }
    expect(past).toBeGreaterThan(100);
    expect(rolledDiffers, "the map with the roll would be wrong here").toBeGreaterThan(0);
  });

  afterAll(async () => {
    motion?.close();
    await device?.disable();
    device?.close();
    await fake?.stop();
  });
});
