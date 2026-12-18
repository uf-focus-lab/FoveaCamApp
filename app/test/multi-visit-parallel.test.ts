// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { fixedVisitBank, parallelVisitBank } from "@modules/multi-fovea/planner/bank";
import { rigTargets, ROLLING_LIMITS } from "@modules/multi-fovea/planner/defaults";
import { VisitLoop } from "@modules/multi-fovea/planner/loop";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { demoRig } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";

const limits = {
  maxMarkers: 8, maxSamples: 1024, maxDurationUs: 500_000,
  run: 0, active: 0, queued: 0, staged: 0, finished: 0, accepted: 0,
  fault: 0, nowUs: 0, events: 0, pose: [], closed: true, stopping: false,
};
const bias = 90, dv = 170, toleranceUs = 2_000;
const fixed = (x: number, y: number) => ({ kind: "fixed" as const, angle: { x, y } });

it("keeps a stereo synchronization point and overlapping ring/strip exposures over recurring passes", async () => {
  const roster = new TargetRoster();
  const targets = rigTargets().map((target, index) => ({
    ...target,
    location: [fixed(-0.004, 0), fixed(-0.001583052452468937, 0.00965920303760272),
      fixed(-0.030665115955649025, 0.012192795886293753)][index],
    program: target.program.kind === "object" ? target.program : {
      ...target.program,
      profile: { ...target.program.profile, scan_hz: 50, scan_amp: 0.84 },
    },
  }));
  roster.sync([targets[1], targets[0], targets[2]]);
  const demo = demoRig();
  let loop = new VisitLoop(roster, new TargetPredictor(), {
    ...demo, ...ROLLING_LIMITS, parallelMonoVisits: true, directHandoff: true, cacheFixedMotion: true, autoReorder: () => true,
    triggerDelayUs: 5_350, responseDelayUs: 5_350, fixedStripAxis: () => 23,
    kinetics: { ringLeadUs: 3_000 }, strobeToleranceUs: toleranceUs,
    motion: { ...demo.motion, toleranceVolts: 0.003, handoffAdvanceUs: 5_350, transferRampUs: 3_000 },
  });
  const waitForPlan = async (planAt: number) => planAt;
  let nowUs = 0;
  for (let pass = 1; pass <= 5; pass++) {
    const stereo = await loop.prepareRolling(nowUs, waitForPlan);
    if (stereo?.kind !== "planned") throw new Error(stereo?.reason ?? "No stereo turn");
    expect(stereo.target.id).toBe("A");
    expect(fixedVisitBank(loop, stereo, nowUs, 5, 3, limits, bias, dv)).toBeUndefined();
    loop.accept(stereo);
    let mono = await loop.prepareRolling(nowUs, waitForPlan);
    if (mono?.kind !== "planned") throw new Error(mono?.reason ?? "No mono turn");
    let bank = parallelVisitBank(loop, mono, nowUs, limits, bias, dv, toleranceUs);
    if (!bank && mono.schedule.directHandoff) {
      loop.retryPreparation();
      mono = await loop.prepareRolling(nowUs, waitForPlan, undefined, false);
      if (mono?.kind !== "planned") throw new Error(mono?.reason ?? "No mono retry");
      bank = parallelVisitBank(loop, mono, nowUs, limits, bias, dv, toleranceUs);
    }
    expect(bank).toBeDefined();
    const { startUs, markers } = bank!.program.schedule;
    expect(bank!.visits.map(v => v.target.id).sort()).toEqual(["B", "C"]);
    expect(startUs).toBeGreaterThanOrEqual(stereo.schedule.startUs + stereo.motion.handoff.tOffsetUs);
    expect(markers[1].tOffsetUs).toBeLessThan(markers[0].tOffsetUs + markers[0].pulseUs);
    expect(bank!.owner.map(v => v.target.eyes)).toEqual(markers.map(m => m.cameras[0]));
    const strip = bank!.visits.find(v => v.target.id === "C")!;
    expect(strip.schedule.waveformUs % 20_000).toBe(0);
    expect(strip.schedule.profile?.scan_axis_deg).toBe(23);
    expect(bank!.loop.nextPass).toBe(pass + 1);
    loop = bank!.loop;
    nowUs = startUs;
  }
});

it("fits multiple short same-eye visits under a longer visit and stops at a stereo barrier", async () => {
  const roster = new TargetRoster();
  const [stereo] = rigTargets();
  const object = (id: string, eyes: "L" | "R", exposureUs: number) => ({
    ...stereo, id, eyes, program: { kind: "object" as const, exposureUs },
  });
  roster.sync([object("L1", "L", 2_000), object("L2", "L", 2_000), object("R1", "R", 45_000),
    stereo, object("L3", "L", 2_000)]);
  const loop = new VisitLoop(roster, new TargetPredictor(), demoRig());
  const first = await loop.prepareRolling(0, async planAt => planAt);
  if (first?.kind !== "planned") throw new Error(first?.reason ?? "No first turn");
  const bank = parallelVisitBank(loop, first, 0, limits, bias, dv, toleranceUs);
  expect(bank?.owner.map(v => v.target.id)).toEqual(["L1", "R1", "L2"]);
  const { startUs, markers } = bank!.program.schedule;
  expect(markers[0].tOffsetUs).toBe(markers[1].tOffsetUs);
  expect(markers[2].tOffsetUs).toBeLessThan(markers[1].tOffsetUs + markers[1].pulseUs);
  const successor = await bank!.loop.prepareRolling(startUs, async planAt => planAt);
  expect(successor).toMatchObject({ kind: "planned", target: { id: "A" } });
});

it("uses one measured preparation budget at both lanes' splice without lowering the solo budget", async () => {
  const roster = new TargetRoster();
  const [barrier] = rigTargets();
  roster.sync([barrier, { ...barrier, id: "L", eyes: "L" }, { ...barrier, id: "R", eyes: "R" }]);
  const loop = new VisitLoop(roster, new TargetPredictor(), {
    ...demoRig(), parallelMonoVisits: true, uploadPreparationUs: () => 20_000,
  });
  const wait = async (planAtUs: number) => planAtUs;
  const start = await loop.prepareRolling(0, wait);
  if (start?.kind !== "planned") throw new Error(start?.reason ?? "No stereo turn");
  loop.accept(start);
  const nowUs = start.schedule.startUs;
  const standalone = await loop.prepareRolling(nowUs, wait);
  if (standalone?.kind !== "planned") throw new Error(standalone?.reason ?? "No mono turn");
  expect(standalone.schedule.directHandoff).toBe(false);
  expect(standalone.schedule.startUs - standalone.schedule.planAtUs).toBe(20_000);

  loop.retryPreparation();
  const measuredUs = 6_000;
  const first = await loop.prepareRolling(nowUs, wait, undefined, true, (target, mate) => {
    expect([target.id, mate.id]).toEqual(["L", "R"]);
    return measuredUs;
  });
  if (first?.kind !== "planned") throw new Error(first?.reason ?? "No mono turn");
  expect(first.schedule.directHandoff).toBe(true);
  expect(parallelVisitBank(loop, first, nowUs, limits, bias, dv, toleranceUs)).toBeUndefined();

  const paired = parallelVisitBank(loop, first, nowUs, limits, bias, dv, toleranceUs, measuredUs);
  expect(paired?.visits.map(visit => visit.schedule.directHandoff)).toEqual([true, true]);
  expect(paired?.visits.map(({ schedule }) => schedule.startUs - schedule.planAtUs)).toEqual([measuredUs, measuredUs]);
});
