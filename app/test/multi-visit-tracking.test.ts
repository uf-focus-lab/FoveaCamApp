// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { steeringField } from "@modules/multi-fovea/planner/field";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { VisitLoop } from "@modules/multi-fovea/planner/loop";
import { predictedStripAxis, TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { calibratedRig } from "@modules/multi-fovea/planner/rig";
import { rigTargets, ROLLING_LIMITS } from "@modules/multi-fovea/planner/defaults";
import { framedStripAmplitude } from "@modules/multi-fovea/planner/scan";
import { demoRig } from "@modules/multi-fovea/planner/simulation";
import { RollingTracks } from "@modules/multi-fovea/planner/tracking";
import { TargetRoster, type TargetDefinition } from "@modules/multi-fovea/planner/targets";

const roi = { x: 688, y: 508, width: 64, height: 64 };
const moving: TargetDefinition["location"] = {
  kind: "track", roi, aimOffset: { x: 0.001, y: 0 }, maxAgeUs: 150_000, maxSpeedRadS: 0.5,
};

function setup(responseDelayUs = 0, triggerDelayUs = 0) {
  const demo = demoRig();
  const wide = {
    field: steeringField({ width: 1440, height: 1080 }, { x: 720, y: 540 }, { x: 3200, y: 3200 },
      { L: roi, R: roi }, demo.motion.A2V, 90),
    size: { width: 1440, height: 1080 }, arm: vi.fn(), disarm: vi.fn(),
    toAngle: ({ x, y }: { x: number; y: number }) => ({ x: (x - 720) / 3200, y: (y - 540) / 3200 }),
  };
  const roster = new TargetRoster(), predictor = new TargetPredictor();
  const journal = new VisitJournal({ source: "rolling" });
  const tracks = new RollingTracks(wide, roster, predictor, journal);
  const rig = calibratedRig(demo.motion.A2V, 200, demo.cameras);
  rig.field = wide.field;
  rig.responseDelayUs = responseDelayUs;
  rig.triggerDelayUs = triggerDelayUs;
  rig.preparationUs = ROLLING_LIMITS.preparationUs;
  rig.objectSettleUs = ROLLING_LIMITS.objectSettleUs;
  const loop = new VisitLoop(roster, predictor, rig);
  const sample = (key: string, atUs: number, dx: number | null, validClock = true, offsetUs = 0, stripAxisDeg?: number, stripLengthPx?: number) => {
    const bbox = dx === null ? null : { ...roi, x: roi.x + dx };
    tracks.observe({ seq: atUs, deviceTimestamp: BigInt(atUs) * 1000n, targets: [
      { id: key, kernel: "kcf", updateMs: 0.2,
        stripAxisRad: stripAxisDeg === undefined ? undefined : stripAxisDeg * Math.PI / 180, stripLengthPx, ...(bbox ? { ok: true, bbox } : { ok: false, bbox: null }) },
    ] }, validClock ? { atUs: atUs - offsetUs, offsetNs: BigInt(offsetUs) * 1_000n } : null);
  };
  return { wide, roster, predictor, tracks, loop, sample };
}

it("tracks through mirror settling and exposure and rejects delayed frames after a reseed", () => {
  const { wide, roster, predictor, tracks, loop, sample } = setup();
  const [object, ring] = rigTargets();
  object.location = moving;
  roster.sync([object, ring]);
  tracks.sync();
  const key = wide.arm.mock.calls[0][0];
  sample(key, 10_000, 10);
  expect(loop.next(11_000)).toMatchObject({ kind: "skipped", reason: "No current track" });
  expect(loop.next(11_000)).toMatchObject({ kind: "planned", target: { id: "B" }, schedule: { settleUs: 0 } });
  sample(key, 40_000, 12);
  sample(key, 60_000, 14);
  const turn = loop.next(70_000);
  if (turn?.kind !== "planned") throw new Error(turn?.reason);
  expect(turn.estimate?.frameId).toBe("C:60000000");
  expect(turn.estimate?.velocity.x).toBeCloseTo(0.03125);
  const { entryUs, settleUs, markers: [trigger] } = turn.schedule;
  expect(settleUs).toBe(8_000);
  expect(trigger.tOffsetUs).toBe(entryUs + settleUs);
  const at = (t: number) => turn.motion.samples.find(s => s.tOffsetUs === t)!;
  const arrival = at(entryUs), first = at(trigger.tOffsetUs), last = at(trigger.tOffsetUs + trigger.pulseUs);
  for (const eye of ["left", "right"] as const) {
    expect(first[eye].x).toBeGreaterThan(arrival[eye].x);
    expect(last[eye].x).toBeGreaterThan(first[eye].x);
  }
  roster.sync([ring, { ...object, label: "renamed", eyes: "L" }]);
  tracks.sync();
  expect(wide.arm).toHaveBeenCalledOnce();
  const current = roster.get("A")!;
  expect(predictor.snapshot(current)?.center).toBeTruthy();
  roster.reseed("A", current.revision, roi);
  tracks.sync();
  expect(wide.disarm).toHaveBeenCalledWith(key);
  const replacement = wide.arm.mock.calls[1][0];
  sample(key, 80_000, 15);
  expect(predictor.snapshot(roster.get("A")!)).toBeUndefined();
  sample(replacement, 90_000, 0);
  sample(replacement, 100_000, 0);
  expect(tracks.telemetry(101_000_000n)[0]).toMatchObject({ status: "tracking", angle: { x: 0.001, y: 0 }, ageMs: 1 });
  roster.sync([ring]);
  tracks.sync();
  expect(wide.disarm).toHaveBeenCalledWith(replacement);
  expect(tracks.telemetry(101_000_000n)).toEqual([]);
});

it("aims the commanded path at physical response time without shifting the shutter", () => {
  const plan = (delayUs: number) => {
    const { wide, roster, tracks, loop, sample } = setup(delayUs);
    const [object] = rigTargets();
    roster.sync([{ ...object, location: moving }]);
    tracks.sync();
    const key = wide.arm.mock.calls[0][0];
    sample(key, 10_000, 0);
    sample(key, 20_000, 4);
    sample(key, 30_000, 8);
    const turn = loop.next(35_000);
    if (turn?.kind !== "planned") throw new Error(turn?.reason);
    return turn;
  };
  const early = plan(0), physical = plan(5350);
  expect(physical.schedule.markers).toEqual(early.schedule.markers);
  expect(physical.forecast!.maxHorizonUs - early.forecast!.maxHorizonUs).toBe(5350);
  const first = (turn: typeof early) => turn.motion.samples.find(s => s.tOffsetUs === turn.schedule.entryUs)!;
  expect(first(physical).left.x).toBeGreaterThan(first(early).left.x);
});

it("completes a 5 Hz tracked strip with the suggested physical forecast budget", () => {
  const { wide, roster, tracks, loop, sample } = setup(5350, 5350);
  const strip = rigTargets()[2];
  if (strip.program.kind !== "strip") throw new Error("Expected a strip");
  strip.program.profile.scan_hz = 5;
  strip.program.profile.scan_window = [0.2, 0.24];
  strip.location = { ...moving, maxAgeUs: 478_000 };
  roster.sync([strip]);
  tracks.sync();
  const key = wide.arm.mock.calls[0][0];
  sample(key, 10_000, 0);
  sample(key, 30_000, 1);
  sample(key, 50_000, 2);
  const turn = loop.next(52_000);
  if (turn?.kind !== "planned") throw new Error(turn?.reason);
  expect(turn.forecast!.maxHorizonUs).toBeLessThan(478_000);
});

it("allows automatic visits to forecast through a long approach only from a fresh observation", () => {
  for (const autoSelected of [false, true]) {
    const roster = new TargetRoster();
    const target = roster.add({
      id: "A", label: "Long approach", enabled: true, eyes: "L", distanceMm: null,
      location: moving, program: { kind: "object", exposureUs: 2000 }, autoSelected,
    });
    const predictor = new TargetPredictor();
    predictor.observe(target, {
      atUs: 0, generation: target.generation, status: "tracked", center: { x: 0.01, y: 0 },
    });
    const rig = { ...demoRig(), entryUs: 180_000 };
    const loop = new VisitLoop(roster, predictor, rig);
    const turn = loop.next(30_000);
    if (autoSelected) {
      expect(turn).toMatchObject({ kind: "planned", forecast: { observationAgeUs: 30_000 } });
      if (turn?.kind !== "planned") throw new Error("Expected a planned visit");
      expect(turn.forecast?.maxHorizonUs).toBeGreaterThan(150_000);
      expect(new VisitLoop(roster, predictor, rig).next(151_000)).toMatchObject({
        kind: "skipped", reason: "Wide observation expired before planning",
      });
    } else {
      expect(turn).toMatchObject({ kind: "skipped", reason: "Track expires before the visit finishes" });
    }
  }
});

it("skips stale, lost, unclocked and out-of-range targets until a valid observation arrives", () => {
  const { wide, roster, tracks, loop, sample } = setup();
  roster.sync([{ ...rigTargets()[1], location: moving }]);
  tracks.sync();
  const key = wide.arm.mock.calls[0][0];
  sample(key, 10_000, 0);
  sample(key, 30_000, 0);
  expect(loop.next(200_000)).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/expires/) });
  expect(tracks.telemetry(200_000_000n)[0].status).toBe("stale");
  sample(key, 210_000, null);
  expect(loop.next(211_000)?.kind).toBe("skipped");
  sample(key, 215_000, 720);
  expect(loop.next(216_000)?.kind).toBe("skipped");
  sample(key, 220_000, 720);
  expect(tracks.telemetry(221_000_000n)[0].status).toBe("outside");
  expect(loop.next(221_000)).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/outside rolling region/) });
  sample(key, 230_000, 0, false);
  expect(loop.next(231_000)?.kind).toBe("skipped");
  sample(key, 235_000, 680);
  sample(key, 240_000, 680);
  expect(loop.next(241_000)).toMatchObject({ kind: "planned", target: { eyes: "L", program: { kind: "ring" } } });
  sample(key, 282_000, 705);
  expect(loop.next(283_000)).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/outside rolling region/) });
});

it("suppresses alternating one-pixel KCF jitter, then follows real motion across an MCU clock update", () => {
  const { wide, roster, predictor, tracks, sample } = setup();
  const target = roster.add({ ...rigTargets()[0], location: moving });
  tracks.sync();
  const key = wide.arm.mock.calls[0][0];
  for (let frame = 1; frame <= 10; frame++) {
    sample(key, frame * 10_000, frame % 2);
    if (frame < 4) continue;
    expect(predictor.snapshot(target)?.velocity.x).toBe(0);
    expect(predictor.predict(target, frame * 10_000 + 50_000)?.x).toBeCloseTo(0.001 + 0.5 / 3200, 9);
  }
  sample(key, 110_000, 2);
  sample(key, 130_000, 6, true, 2_000);
  expect(predictor.snapshot(target)?.velocity.x).toBeCloseTo(0.0625, 9);
  expect(predictor.predict(target, 178_000)?.x).toBeCloseTo(0.001 + 16 / 3200, 9);
});

it("skips every overspeed sample until consecutive observations are within the configured limit", () => {
  const { wide, roster, predictor, tracks, sample } = setup();
  const target = roster.add({ ...rigTargets()[0], location: moving });
  tracks.sync();
  const key = wide.arm.mock.calls[0][0];
  sample(key, 10_000, 0);
  for (let i = 1; i <= 4; i++) {
    const now = 10_000 + i * 10_000;
    sample(key, now, 20 * i);
    expect(predictor.predict(target, now + 40_000)).toBeUndefined();
  }
  sample(key, 60_000, 80);
  expect(predictor.predict(target, 100_000)?.x).toBeCloseTo(0.026);
  sample(key, 70_000, null);
  sample(key, 80_000, 0);
  expect(predictor.predict(target, 120_000)).toBeUndefined();
  sample(key, 90_000, 20);
  expect(predictor.predict(target, 130_000)).toBeUndefined();
  sample(key, 100_000, 20);
  expect(predictor.predict(target, 140_000)?.x).toBeCloseTo(0.00725);
});

it("retimes the approach for a moving strip and gates excess calibrated travel", () => {
  const { wide, roster, predictor, tracks, sample } = setup();
  const rig = calibratedRig({ L: p => ({ x: p.x * 700, y: p.y * 700 }),
    R: p => ({ x: p.x * 700, y: p.y * 700 }) }, 200, demoRig().cameras);
  const loop = new VisitLoop(roster, predictor, rig);
  roster.add({ ...rigTargets()[2], location: moving });
  tracks.sync();
  sample(wide.arm.mock.calls[0][0], 1_000, 86);
  sample(wide.arm.mock.calls[0][0], 20_000, 86);
  const turn = loop.next(22_000);
  if (turn?.kind !== "planned") throw new Error(turn?.reason);
  expect(turn.schedule.entryUs).toBeGreaterThan(18_000);
  expect(turn.motion.peakSlewVoltsPerMs).toBeLessThanOrEqual(1.5);
  rig.motion.voltageLimit = 10;
  expect(new VisitLoop(roster, predictor, rig).next(23_000)).toMatchObject({
    kind: "skipped", reason: expect.stringMatching(/voltage outside/),
  });
});

it("uses the fractional LED midpoint and re-arms when overriding Auto", () => {
  const { wide, roster, tracks } = setup();
  const target = { ...rigTargets()[0], location: moving };
  roster.sync([target]);
  tracks.sync();
  const key = wide.arm.mock.calls[0][0];
  expect(wide.arm).toHaveBeenCalledWith(key, roi, "auto", false);
  tracks.observe({ seq: 1, deviceTimestamp: 10_000_000n, targets: [
    { id: key, ok: true, bbox: { ...roi, x: roi.x + 3.25 }, kernel: "strip", updateMs: 0.05 },
  ] }, { atUs: 10_000, offsetNs: 0n });
  const row = tracks.telemetry(10_000_000n)[0];
  expect(row.kernel).toBe("strip");
  expect(row.angle?.x).toBeCloseTo(0.001 + 3.25 / 3200, 8);
  roster.sync([{ ...target, location: { ...moving, kernel: "kcf" } }]);
  tracks.sync();
  expect(wide.disarm).toHaveBeenCalledWith(key);
  expect(wide.arm).toHaveBeenLastCalledWith(expect.any(String), roi, "kcf", false);
  expect(tracks.telemetry(10_000_000n)[0].kernel).toBeUndefined();
});

it("predicts the per-frame strip axis at exposure midpoint without editing the roster", () => {
  const { wide, roster, predictor, tracks, loop, sample } = setup(5350, 5350);
  const strip = rigTargets()[2];
  if (strip.program.kind !== "strip") throw new Error("Expected a strip");
  strip.location = { ...moving, maxAgeUs: 450_000 };
  strip.program.autoAxis = true;
  const configuredAxis = strip.program.profile.scan_axis_deg;
  roster.sync([strip]);
  const target = roster.get(strip.id)!;
  tracks.sync();
  expect(wide.arm.mock.calls[0][3]).toBe(true);
  const key = wide.arm.mock.calls[0][0];
  [4, 6, 8, 10, 12].forEach((angle, i) => sample(key, 10_000 + i * 20_000, 0, true, 0, angle));
  const turn = loop.next(95_000);
  if (turn?.kind !== "planned") throw new Error(turn?.reason ?? "No visit");
  const [marker] = turn.schedule.markers;
  const midpoint = turn.schedule.startUs + marker.tOffsetUs + marker.pulseUs / 2;
  expect(turn.estimate?.stripAxis).toEqual({ atUs: 90_000, angleDeg: 12, velocityDegS: 100 });
  expect(turn.schedule.profile!.scan_axis_deg).toBeCloseTo(12 + Math.min(25, (midpoint - 90_000) / 10_000));
  expect(roster.get(strip.id)).toBe(target);
  expect(strip.program.profile.scan_axis_deg).toBe(configuredAxis);

  strip.program.autoAxis = false;
  roster.sync([strip]);
  tracks.sync();
  expect(wide.arm).toHaveBeenCalledOnce();
  expect(predictedStripAxis(roster.get(strip.id)!, predictor.snapshot(roster.get(strip.id)!), midpoint)).toBeUndefined();
});

it("unwraps an undirected strip axis and stops its angular forecast on reversal", () => {
  const { wide, roster, predictor, tracks, sample } = setup();
  const strip = rigTargets()[2];
  if (strip.program.kind !== "strip") throw new Error("Expected a strip");
  strip.location = moving;
  strip.program.autoAxis = true;
  strip.program.profile.scan_axis_deg = 80;
  roster.sync([strip]);
  tracks.sync();
  const target = roster.get(strip.id)!;
  const key = wide.arm.mock.calls[0][0];
  [87, 89, -89, -87, -85].forEach((angle, i) => sample(key, 10_000 + i * 20_000, 0, true, 0, angle));
  expect(predictor.snapshot(target)?.stripAxis).toEqual({ atUs: 90_000, angleDeg: 95, velocityDegS: 100 });
  sample(key, 110_000, 0, true, 0, -88);
  expect(predictor.snapshot(target)?.stripAxis).toEqual({ atUs: 110_000, angleDeg: 92, velocityDegS: 0 });
  sample(key, 130_000, null);
  expect(predictor.snapshot(target)?.stripAxis).toBeUndefined();
});

it("reserves a rotated framing margin only for automatic amplitude and calibrated eyes", () => {
  const plan = (amplitudeOverride: boolean, angle = 30, width = 100, missingRightFov = false) => {
    const { wide, roster, tracks, loop, sample } = setup();
    wide.field.foveaFov = { L: { x: .06, y: .037 }, R: { x: .052, y: .04 } };
    if (missingRightFov) delete wide.field.foveaFov.R;
    const strip = rigTargets()[2];
    if (strip.program.kind !== "strip") throw new Error("Expected a strip");
    strip.location = { ...moving, maxAgeUs: 450_000 };
    strip.autoSelected = true;
    strip.eyes = "stereo";
    strip.amplitudeOverride = amplitudeOverride;
    strip.program.autoAxis = true;
    strip.program.profile = { ...strip.program.profile, scan_amp: .7, scan_hz: 20, scan_window: [0, 1] };
    roster.sync([strip]);
    tracks.sync();
    const key = wide.arm.mock.calls[0][0];
    for (const i of [1, 2, 3, 4]) sample(key, i * 20_000, 0, true, 0, angle, width);
    const turn = loop.next(85_000);
    if (turn?.kind !== "planned") throw new Error(turn?.reason ?? "No visit");
    expect(strip.program.profile.scan_amp).toBe(.7);
    return turn.schedule.profile!;
  };
  const automatic = plan(false);
  expect(automatic.scan_amp).toBeLessThan(.7);
  expect(automatic.scan_amp).toBeGreaterThanOrEqual(.56);
  expect(plan(false, 30.4).scan_amp).toBe(automatic.scan_amp);
  expect(plan(true).scan_amp).toBe(.7);
  expect(plan(false, 2).scan_amp).toBe(.7);
  expect(plan(false, 30, 100, true).scan_amp).toBe(.7);
  expect(framedStripAmplitude(automatic, .07, { x: .052, y: .035 })).toBe(automatic.scan_amp);
});

it("retains a recent strip-axis fit through missing axes without refreshing its timestamp", () => {
  const { wide, roster, predictor, tracks, sample } = setup();
  const strip = rigTargets()[2];
  if (strip.program.kind !== "strip") throw new Error("Expected a strip");
  strip.location = moving;
  strip.program.autoAxis = true;
  roster.sync([strip]);
  tracks.sync();
  const target = roster.get(strip.id)!;
  const key = wide.arm.mock.calls[0][0];
  [4, 6, 8, 10, 12].forEach((angle, i) => sample(key, 10_000 + i * 20_000, 0, true, 0, angle, 100));
  sample(key, 110_000, 0);
  const held = predictor.snapshot(target)!;
  expect(held.atUs).toBe(110_000);
  expect(held.stripAxis).toEqual({ atUs: 90_000, angleDeg: 12, velocityDegS: 100 });
  expect(held.stripLengthRad).toBeCloseTo(100 / 3200);
  expect(predictedStripAxis(target, held, 130_000)).toBeCloseTo(16);
  expect(predictedStripAxis(target, held, 205_000, 191_000)).toBeUndefined();
  sample(key, 130_000, 0, true, 0, 16, 100);
  expect(predictor.snapshot(target)?.stripAxis).toEqual({ atUs: 130_000, angleDeg: 16, velocityDegS: 100 });
  sample(key, 250_000, 0);
  expect(predictor.snapshot(target)?.stripAxis).toBeUndefined();
  sample(key, 270_000, 0, true, 0, 30, 100);
  expect(predictor.snapshot(target)?.stripAxis?.velocityDegS).toBe(0);
});
