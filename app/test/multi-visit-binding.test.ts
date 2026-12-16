// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { expect, it } from "vitest";
import { VisitLoop } from "@modules/multi-fovea/planner/loop";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";

function movingScan(kind: "ring" | "strip" = "ring") {
  const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), { ...demoRig(), preparationUs: 4_000 });
  const [object, ring, strip] = demoTargets();
  const scan = kind === "ring" ? ring : strip;
  if (scan.program.kind === "object") throw new Error("Invalid scan fixture");
  scan.program.profile.scan_hz = 10;
  if (object.location.kind !== "track") throw new Error("Invalid track fixture");
  const target = loop.roster.add({ ...scan, location: { ...object.location, maxAgeUs: 300_000 } });
  const observe = (atUs: number) => loop.predictor.observe(target, {
    generation: target.generation, status: "tracked", atUs, center: { x: 0, y: 0 },
  });
  observe(0);
  return { loop, target, observe };
}

it("refreshes a moving strip before upload without changing its slot on a late wake", async () => {
  const { loop, observe } = movingScan("strip");
  const waits: number[] = [];
  const wake = async (atUs: number) => {
    waits.push(atUs);
    observe(atUs - 3000);
    return atUs + 500;
  };
  const a = await loop.prepareRolling(0, wake);
  if (a?.kind !== "planned") throw new Error("Expected first reservation");
  loop.accept(a);
  const b = await loop.prepareRolling(a.schedule.startUs, wake);
  if (b?.kind !== "planned") throw new Error("Expected repeat reservation");
  for (const { schedule, estimate, forecast } of [a, b]) {
    expect(schedule.waveformUs % schedule.periodUs).toBe(0);
    expect(waits).toContain(schedule.planAtUs);
    expect(estimate?.atUs).toBe(schedule.planAtUs - 3000);
    expect(forecast).toMatchObject({
      plannedAtUs: schedule.planAtUs + 500, observationAgeUs: 3500,
    });
    expect(forecast!.maxHorizonUs).toBeGreaterThanOrEqual(schedule.endUs - schedule.exitUs - estimate!.atUs);
    expect(forecast!.maxHorizonUs).toBeLessThanOrEqual(schedule.endUs - estimate!.atUs);
    expect(schedule.phaseWaitUs).toBeLessThan(schedule.periodUs);
  }
  expect(b.schedule.startUs).toBe(a.schedule.startUs + a.motion.handoff.tOffsetUs);
  expect(b.schedule.entryUs).toBeGreaterThan(a.schedule.entryUs);
  expect(b.schedule.waveformUs - a.schedule.waveformUs).toBe(200_000);
});

it("waits for a fresh observation during readout and honors removal while waiting", async () => {
  const rig = demoRig();
  rig.preparationUs = 3000;
  rig.cameras.L = { ...rig.cameras.L, overlap: false, readoutUs: 160_000 };
  const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), rig);
  const [fixed] = demoTargets(true);
  loop.roster.add(fixed);
  const moving = loop.roster.add({ ...demoTargets()[0], id: "B" });
  expect(loop.next(0)).toMatchObject({ kind: "planned" });
  const turn = await loop.prepareRolling(3000, async atUs => {
    loop.predictor.observe(moving, {
      generation: moving.generation, status: "tracked", atUs: atUs - 2000, center: { x: 0, y: 0 },
    });
    return atUs;
  });
  expect(turn).toMatchObject({ visit: 2, estimate: { atUs: 160_000 }, schedule: { planAtUs: 162_000 } });

  const { loop: removed, target } = movingScan("strip");
  const skip = await removed.prepareRolling(0, async atUs => {
    removed.roster.remove(target.id, target.revision);
    return atUs;
  });
  expect(skip).toMatchObject({ kind: "skipped", visit: 1, reason: "Removed during pass" });
});

it("refreshes the upload budget after choosing a new pass order", async () => {
  const rig = { ...demoRig(), preparationUs: 4000, autoReorder: () => true };
  const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), rig);
  loop.roster.sync(demoTargets(true));
  const first = await loop.prepareRolling(0, async t => t, async () => 24_000);
  if (first?.kind !== "planned") throw Error("Expected a planned first visit");
  expect(first.schedule.startUs).toBeGreaterThanOrEqual(28_000);
  loop.accept(first);
  const close = first.schedule.startUs + first.motion.handoff.tOffsetUs;
  const second = await loop.prepareRolling(close, async t => t);
  if (second?.kind !== "planned") throw Error("Expected another visit");
  expect(second.schedule.directHandoff).toBe(false);
  expect(second.schedule.startUs).toBeGreaterThanOrEqual(first.schedule.endUs);
  expect(second.motion.samples[0]).toEqual({ ...first.motion.samples.at(-1), tOffsetUs: 0 });
});
