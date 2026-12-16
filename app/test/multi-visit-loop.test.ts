// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { describe, expect, it } from "vitest";
import { DEFAULT_VISIT_SCAN } from "@modules/multi-fovea/planner/scan";
import { VisitLoop, type VisitRig } from "@modules/multi-fovea/planner/loop";
import { demoRig } from "@modules/multi-fovea/planner/simulation";
import { calibratedRig } from "@modules/multi-fovea/planner/rig";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { steeringField } from "@modules/multi-fovea/planner/field";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { TargetRoster, type TargetDefinition } from "@modules/multi-fovea/planner/targets";

const camera = { minPulseUs: 10, maxPulseUs: 100_000, maxFps: 100, readoutUs: 10_000, overlap: true, guardUs: 0 };
const rig: VisitRig = {
  runOriginUs: 0, preparationUs: 0, entryUs: 6_000, exitUs: 2_000,
  cameras: { L: camera, R: camera },
  initial: { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } },
  motion: {
    baselineMm: 200, shiftRad: 0, maxSamples: 2048,
    toleranceVolts: 0.003, voltageLimit: 170, maxSlewVoltsPerMs: 30,
    A2V: { L: p => ({ x: p.x * 200, y: p.y * 200 }), R: p => ({ x: p.x * 190, y: p.y * 190 }) },
  },
};

function target(id: string): TargetDefinition {
  return {
    id, label: id, eyes: "stereo", enabled: true, distanceMm: null,
    location: { kind: "fixed", angle: { x: 0.01, y: -0.02 } },
    program: { kind: "object", exposureUs: 2_000 },
  };
}

function planned(loop: VisitLoop, nowUs = 0) {
  const result = loop.next(nowUs);
  if (result?.kind !== "planned") throw new Error(result?.reason ?? "Empty pass");
  return result;
}

describe("rolling visit loop", () => {
  it("binds a transient fixed strip orientation without changing the target or reusing stale motion", () => {
    const roster = new TargetRoster();
    const strip = roster.add({ ...target("S"), location: { kind: "fixed", angle: { x: 0, y: 0 } },
      program: { kind: "strip", autoAxis: true,
        profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear", scan_amp: .2, scan_axis_deg: 0 } } });
    let angleDeg: number | undefined = 20;
    const loop = new VisitLoop(roster, new TargetPredictor(), {
      ...rig, cacheFixedMotion: true, fixedStripAxis: () => angleDeg,
    });
    planned(loop);
    const first = planned(loop);
    angleDeg = -25;
    const second = planned(loop);
    expect(first.target).toBe(strip);
    expect(second.target).toBe(strip);
    expect(first.schedule.profile?.scan_axis_deg).toBe(20);
    expect(second.schedule.profile?.scan_axis_deg).toBe(-25);
    expect(second.motion).not.toEqual(first.motion);
    angleDeg = undefined;
    expect(planned(loop).schedule.profile?.scan_axis_deg).toBe(0);
  });

  it("keeps two moving strips alternating and prioritizes the strip whose upload was not accepted", async () => {
    const roster = new TargetRoster();
    const addStrip = (id: string, x: number) => roster.add({
      ...target(id), autoSelected: true,
      location: { kind: "track", kernel: "strip", roi: { x, y: 0, width: 16, height: 16 },
        aimOffset: { x: 0, y: 0 }, maxAgeUs: 150_000, maxSpeedRadS: .5 },
      program: { kind: "strip", profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear", scan_amp: .2 } },
    });
    const a = addStrip("A", 0), b = addStrip("B", 20);
    const predictor = new TargetPredictor();
    const loop = new VisitLoop(roster, predictor, { ...rig, autoReorder: () => true });
    let nowUs = 100_000;
    const observe = () => {
      for (const [strip, x] of [[a, -.02], [b, .02]] as const) {
        predictor.observe(strip, { generation: strip.generation, atUs: nowUs,
          center: { x, y: 0 }, status: "tracked" });
      }
    };
    async function draft() {
      observe();
      const turn = await loop.prepareRolling(nowUs, async atUs => {
        nowUs = atUs;
        observe();
        return nowUs;
      });
      if (turn?.kind !== "planned") throw new Error(turn?.reason ?? "Empty pass");
      return turn;
    }
    // Neither an available plan nor a discarded upload satisfies service.
    const rejected = await draft();
    expect(rejected.target.id).toBe("A");
    const accepted = await draft();
    expect(accepted.target.id).toBe("B");
    loop.accept(accepted);
    roster.reorder(["B", "A"]);
    const recovery = await draft();
    expect(recovery.target.id).toBe("A");
    expect(loop.isUnderserved(recovery)).toBe(true);
    loop.accept(recovery);
    const following = await draft();
    expect(following.target.id).toBe("B");
    loop.accept(following);
    expect((await draft()).target.id).toBe("A");
  });

  it("caches fixed motion across absolute times and invalidates changed path inputs", () => {
    const frame = { width: 1440, height: 1080 };
    const field = steeringField(frame, { x: 720, y: 540 }, { x: 3000, y: 3000 },
      { L: frame, R: frame }, rig.motion.A2V, 170);
    const fixedRig: VisitRig = {
      ...rig, cacheFixedMotion: true, field,
      motion: { ...rig.motion, A2V: { ...rig.motion.A2V } },
    };
    const roster = new TargetRoster();
    const ring = roster.add({ ...target("R"), location: { kind: "fixed", angle: { x: 0, y: 0 } }, program: {
      kind: "ring", profile: { ...DEFAULT_VISIT_SCAN, scan_amp: .25 },
    } });
    const loop = new VisitLoop(roster, new TargetPredictor(), fixedRig);
    const fromRest = planned(loop), firstRepeat = planned(loop), same = planned(loop);
    expect(same.schedule.startUs).toBeGreaterThan(firstRepeat.schedule.startUs);
    expect(firstRepeat.motion).not.toBe(fromRest.motion);
    expect(same.motion).toBe(firstRepeat.motion);
    expect(Object.isFrozen(same.motion.samples[0].left)).toBe(true);
    expect(Object.isFrozen(fixedRig.initial.left)).toBe(false);

    field.radii.L[0] *= .99;
    const newField = planned(loop);
    expect(newField.motion).not.toBe(same.motion);
    expect(newField.motion).toEqual(same.motion);

    const original = fixedRig.motion.A2V.R;
    fixedRig.motion.A2V.R = angle => original(angle);
    const newCalibration = planned(loop);
    expect(newCalibration.motion).not.toBe(newField.motion);
    expect(newCalibration.motion).toEqual(newField.motion);

    roster.add(target("A"));
    roster.reorder(["A", ring.id]);
    const object = planned(loop), differentApproach = planned(loop);
    expect(differentApproach.target).toBe(ring);
    expect(differentApproach.motion).not.toBe(newCalibration.motion);
    expect(differentApproach.motion.samples[0]).toEqual({ ...object.motion.samples.at(-1), tOffsetUs: 0 });

    fixedRig.motion.voltageLimit = .1;
    expect(loop.next(0)).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/voltage/) });
  });

  it.each(["steering", "vergence"])("compiles live %s again even when its fixed-target output repeats", policy => {
    const r: VisitRig = { ...rig, cacheFixedMotion: true };
    const fixed = target("A");
    if (fixed.location.kind !== "fixed") throw new Error("Expected a fixed location");
    const { angle } = fixed.location;
    if (policy === "steering") r.steering = () => angle;
    else {
      fixed.autoVergence = true;
      r.vergenceDistance = () => 100_000;
    }
    const roster = new TargetRoster();
    roster.add(fixed);
    const loop = new VisitLoop(roster, new TargetPredictor(), r);
    planned(loop);
    const a = planned(loop), b = planned(loop);
    expect(b.motion).not.toBe(a.motion);
    expect(b.motion).toEqual(a.motion);
  });

  it("keeps the reserved revision, picks up upcoming edits and admits new IDs next pass", () => {
    const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), rig);
    const { roster } = loop;
    expect(loop.next(0)).toBeNull();
    const first = roster.add(target("A"));
    const second = roster.add(target("B"));
    const third = roster.add(target("C"));
    const a = planned(loop);
    roster.update(first.id, first.revision, { label: "after reservation" });
    roster.update(second.id, second.revision, { eyes: "R" });
    roster.remove(third.id, third.revision);
    roster.add(target("D"));
    roster.reorder(["D", "A", "B"]);
    expect(a.target.label).toBe("A");
    expect(planned(loop)).toMatchObject({ pass: 1, visit: 2, target: { id: "B", eyes: "R", revision: 2 } });
    expect(loop.next(0)).toMatchObject({ kind: "skipped", pass: 1, visit: 3, targetId: "C" });
    expect(loop.nextPass).toBe(2);
    expect(planned(loop)).toMatchObject({ pass: 2, visit: 4, target: { id: "D" }, schedule: { startUs: 20_000 } });
  });

  it("carries the held pose and camera timing across mono visits and pass boundaries", () => {
    const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), {
      ...rig, cameras: { L: camera, R: { ...camera, readoutUs: 11_000 } },
    });
    loop.roster.add(target("A"));
    loop.roster.add({ ...target("B"), eyes: "L", program: { kind: "ring",
      profile: { ...DEFAULT_VISIT_SCAN, scan_window: [0, 1] } } });
    loop.roster.add({ ...target("C"), eyes: "R", program: { kind: "strip",
      profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear" } } });
    const a = planned(loop), b = planned(loop), c = planned(loop), d = planned(loop);
    expect(c.schedule.endUs).toBe(c.schedule.waveformUs + c.schedule.periodUs + c.schedule.exitUs);
    expect(d.schedule.startUs).toBe(c.schedule.endUs);
    expect(d.schedule.transferStretchUs).toBe(1_000);
    for (const [prev, next] of [[a, b], [b, c], [c, d]]) {
      expect(next.motion.samples[0]).toEqual({ ...prev.motion.samples.at(-1), tOffsetUs: 0 });
    }
    expect(c.motion.samples.at(-1)!.left).toEqual(b.motion.samples.at(-1)!.left);
  });

  it("samples the dragged aim per visit and keeps the accepted endpoint for the next transfer", () => {
    let aim: { x: number; y: number } | undefined = { x: .02, y: .01 };
    const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), { ...rig, steering: () => aim });
    const moving = loop.roster.add({ ...target("A"), location: {
      kind: "track", roi: { x: 0, y: 0, width: 64, height: 64 }, aimOffset: { x: 0, y: 0 },
      maxAgeUs: 12_000, maxSpeedRadS: 1,
    } });
    const a = planned(loop);
    aim = { x: -.01, y: .01 };
    const b = planned(loop);
    expect(a.motion.samples.at(-1)!.left.x).toBeCloseTo(4);
    expect(b.motion.samples[0].left.x).toBeCloseTo(4);
    expect(b.motion.samples.at(-1)!.left.x).toBeCloseTo(-2);
    expect(b.target).toBe(moving);
    aim = undefined;
    expect(loop.next(0)).toMatchObject({ reason: "No current track" });
  });

  it("skips missing or stale tracks without advancing the preceding endpoint or trigger times", () => {
    const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), { ...rig, preparationUs: 1_000 });
    const moving = loop.roster.add({ ...target("A"), location: {
      kind: "track", roi: { x: 0, y: 0, width: 64, height: 64 }, aimOffset: { x: 0, y: 0 },
      maxAgeUs: 12_000, maxSpeedRadS: 1,
    } });
    expect(loop.next(0)).toMatchObject({ kind: "skipped", reason: "No current track" });
    loop.predictor.observe(moving, {
      atUs: 5_000, generation: moving.generation, status: "tracked", center: { x: 0, y: 0 }, frameId: "C1",
    });
    expect(loop.next(10_000)).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/expires/) });
    loop.predictor.observe(moving, {
      atUs: 11_000, generation: moving.generation, status: "tracked", center: { x: 0.003, y: 0 }, frameId: "C2",
    });
    const accepted = planned(loop, 11_000);
    expect(accepted).toMatchObject({ pass: 3, visit: 3, schedule: { startUs: 12_000 }, estimate: { frameId: "C2" } });
    const integrationEnd = accepted.motion.samples.find(s => s.tOffsetUs === 8_000)!;
    expect(integrationEnd.left.x).toBeCloseTo(1.5);
  });

  it("allows a valid target after a failed motion compile and budgets upload from bank availability", () => {
    const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), { ...rig, preparationUs: 11_000 });
    loop.roster.add(target("A"));
    loop.roster.add({ ...target("B"), location: { kind: "fixed", angle: { x: 1, y: 0 } } });
    loop.roster.add(target("C"));
    const first = planned(loop);
    expect(loop.next(0)).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/voltage/) });
    const next = planned(loop);
    expect(next.schedule.startUs).toBe(22_000);
    expect(next.motion.samples[0]).toEqual({ ...first.motion.samples.at(-1), tOffsetUs: 0 });
  });

  it("extends an approach when crossing the field without shifting the exposure within the hold", () => {
    const rig = demoRig();
    const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), rig);
    for (const x of [-0.24, 0.24]) {
      loop.roster.add({ ...target(String(x)), distanceMm: 5_000, location: { kind: "fixed", angle: { x, y: 0 } } });
    }
    const left = planned(loop), right = planned(loop);
    expect(right.schedule.startUs).toBe(left.schedule.startUs + left.motion.handoff.tOffsetUs);
    expect(right.schedule.entryUs).toBeGreaterThan(rig.entryUs);
    expect(right.schedule.markers[0]).toMatchObject({ tOffsetUs: right.schedule.entryUs, pulseUs: 2_000 });
    expect(right.motion.peakSlewVoltsPerMs).toBeLessThanOrEqual(rig.motion.maxSlewVoltsPerMs);
    expect(right.visit).toBe(2);
  });

  it.each([
    { distanceMm: null, angle: { x: -0.135, y: 0.11 }, ringAngle: { x: 0.14, y: -0.11 } },
    { distanceMm: null, angle: { x: 0.00578, y: 0.02113 }, ringAngle: { x: 0, y: 0 } },
    { distanceMm: 5937, angle: { x: 0.01297, y: 0.02492 }, ringAngle: { x: 0.001, y: 0.012 } },
  ])("reaches the ring tangent within the slew limit after stereo aim $angle", ({ distanceMm, angle, ringAngle }) => {
    const volts = ({ x, y }: { x: number; y: number }) => ({ x: 917 * x, y: 1029 * y });
    const tour = calibratedRig({ L: volts, R: volts }, 200, rig.cameras);
    const loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), tour);
    const [object, ring] = rigTargets();
    loop.roster.add({ ...object, distanceMm, location: { kind: "fixed", angle } });
    loop.roster.add({ ...ring, location: { kind: "fixed", angle: ringAngle } });
    const previous = planned(loop);
    const next = planned(loop);
    expect(next.schedule.entryUs).toBeGreaterThan(tour.entryUs);
    expect(next.motion.samples[0]).toEqual({ ...previous.motion.samples.at(-1), tOffsetUs: 0 });
    expect(next.schedule.markers[0].tOffsetUs + next.schedule.startUs).toBe(next.schedule.waveformUs);
    expect(next.schedule.phaseWaitUs).toBe(0);
    expect(next.motion.peakSlewVoltsPerMs).toBeLessThanOrEqual(tour.motion.maxSlewVoltsPerMs);
  });
});

it("keeps the chosen pass order when auto reorder is disabled mid-pass", () => {
  const roster = new TargetRoster();
  roster.add({ ...target("A"), location: { kind: "fixed", angle: { x: .02, y: 0 } } });
  roster.add({ ...target("B"), location: { kind: "fixed", angle: { x: 0, y: 0 } } });
  let auto = true;
  const loop = new VisitLoop(roster, new TargetPredictor(), { ...rig, autoReorder: () => auto });
  expect(planned(loop).target.id).toBe("B");
  auto = false;
  expect(planned(loop).target.id).toBe("A");
  expect([planned(loop).target.id, planned(loop).target.id]).toEqual(["A", "B"]);
  expect(roster.list().map(t => t.id)).toEqual(["A", "B"]);
});

it("chooses the shorter angular transfer even when the voltage axes have different gains", () => {
  const roster = new TargetRoster();
  roster.add({ ...target("far"), location: { kind: "fixed", angle: { x: .02, y: 0 } } });
  roster.add({ ...target("near"), location: { kind: "fixed", angle: { x: 0, y: .01 } } });
  const convert = (p: { x: number; y: number }) => ({ x: 100 * p.x, y: 500 * p.y });
  const loop = new VisitLoop(roster, new TargetPredictor(), { ...rig, autoReorder: () => true,
    motion: { ...rig.motion, A2V: { L: convert, R: convert } } });
  expect(planned(loop).target.id).toBe("near");
});

it("preserves strip phase and camera recovery despite bank polling jitter", async () => {
  const slow = { ...camera, maxFps: 36, overlap: false, readoutUs: 12_000 };
  const rig = { ...demoRig(), preparationUs: 20_000, bankPollAllowanceUs: 3_000,
    cameras: { L: slow, R: slow } };
  const roster = new TargetRoster();
  roster.add({ ...target("ring"), location: { kind: "fixed", angle: { x: 0, y: 0 } },
    program: { kind: "ring", autoTiming: true,
      profile: { ...DEFAULT_VISIT_SCAN, scan_amp: 0.04, scan_hz: 200 } } });
  roster.add({ ...target("strip"), program: { kind: "strip",
    profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear", scan_amp: 0.04, scan_hz: 200 } } });
  const loop = new VisitLoop(roster, new TargetPredictor(), rig);
  let nowUs = 0;
  const turns = [];
  for (const jitter of [1_000, 1_500, 2_500, 500, 1_200, 2_300, 500, 2_900]) {
    const turn = await loop.prepareRolling(nowUs, async t => t);
    if (turn?.kind !== "planned") throw new Error(turn?.reason ?? "Missing visit");
    loop.accept(turn);
    nowUs = turn.schedule.startUs + jitter;
    turns.push(turn);
  }
  const waveforms = turns.map(({ target, schedule }) => {
    expect(schedule.markers[0].pulseUs).toBe(5_000);
    if (target.program.kind === "strip") expect(schedule.waveformUs % 5_000).toBe(0);
    else expect(schedule.phaseWaitUs).toBe(0);
    return schedule.waveformUs;
  });
  for (let i = 4; i < turns.length; i++) {
    expect(waveforms[i] - waveforms[i - 1]).toBeGreaterThanOrEqual(1e6 / slow.maxFps);
  }
});

it("only reuses the bank after the shutter closes during an early handoff", () => {
  const roster = new TargetRoster();
  for (const id of ["A", "B", "C"])
    roster.add({ ...target(id), program: { kind: "object", exposureUs: 10_000 } });
  const loop = new VisitLoop(roster, new TargetPredictor(), {
    ...rig, entryUs: 4_000, directHandoff: true, triggerDelayUs: 5_350, preparationUs: 12_000,
    motion: { ...rig.motion, handoffAdvanceUs: 5_350 },
  });
  const a = planned(loop), b = planned(loop), c = planned(loop);
  expect(b.schedule.startUs).toBe(a.schedule.nextPrevious.L!.endUs - 5_350);
  const bHandoffUs = b.schedule.startUs + b.motion.handoff.tOffsetUs;
  expect(bHandoffUs).toBeGreaterThan(b.schedule.startUs + 12_000);
  expect(bHandoffUs).toBeLessThan(a.schedule.nextPrevious.L!.endUs + 12_000);
  expect(c.schedule.directHandoff).toBe(false);
});

function calibratedTriplet() {
  const timing = { triggerDelayUs: 5_350, responseDelayUs: 5_350, kinetics: { ringLeadUs: 3_000 } };
  const volts = ({ x, y }: { x: number; y: number }) => ({ x: 1100 * x, y: 1100 * y });
  const budget = { ...camera, maxFps: 200, readoutUs: 12_000, guardUs: 2_000 };
  const calibrated = calibratedRig({ L: volts, R: volts }, 200, { L: budget, R: budget }, undefined, timing);
  const targets = rigTargets(10_000).map(target => {
    const { program } = target;
    if (program.kind !== "object") {
      program.profile.scan_hz = 100;
      program.profile.scan_amp = 0.4;
    }
    target.eyes = "stereo";
    return target;
  });
  const clock: VisitRig = {
    ...calibrated, ...timing, objectSettleUs: 8_000, shortObjectSettleUs: 3_000,
    bankPollAllowanceUs: 1_000, directHandoff: true,
    motion: { ...calibrated.motion, handoffAdvanceUs: 5_350 },
  };
  return { clock, targets };
}

it.each([false, true])("settles close objects on a calibrated three-target pass (automatic order %s)", autoReorder => {
  const { clock, targets } = calibratedTriplet();
  const roster = new TargetRoster();
  roster.sync(targets);
  let preparationUs = 20_000;
  const loop = new VisitLoop(roster, new TargetPredictor(), {
    ...clock, preparationUs, uploadPreparationUs: () => preparationUs, autoReorder: () => autoReorder,
  });
  let nowUs = 0;
  const turns = Array.from({ length: 24 }, (_, i) => {
    if (i === 9) preparationUs = 8_000;
    const turn = planned(loop, nowUs);
    nowUs = turn.schedule.startUs + 500;
    return turn;
  });
  if (!autoReorder) expect(turns[0].schedule.settleUs).toBe(8_000);
  for (const [i, { target, schedule }] of turns.entries()) {
    if (i < 15) continue;
    expect(turns[i].motion.peakSlewVoltsPerMs).toBeLessThanOrEqual(clock.motion.maxSlewVoltsPerMs);
    if (target.program.kind === "object") {
      expect(schedule.exitUs).toBe(2_000);
      expect(schedule.settleUs).toBe(schedule.directHandoff ? 3_000 : 8_000);
    }
    if (target.program.kind === "ring") expect(schedule.phaseWaitUs).toBe(0);
    if (target.program.kind === "strip") expect(schedule.waveformUs % schedule.periodUs).toBe(0);
  }
  const object = roster.get("A")!;
  roster.update(object.id, object.revision, { location: { kind: "fixed", angle: { x: 0.05, y: 0 } } });
  const far = Array.from({ length: 3 }, () => {
    const turn = planned(loop, nowUs);
    nowUs = turn.schedule.startUs + 500;
    return turn;
  }).find(turn => turn.target.id === "A");
  expect(far?.schedule.settleUs).toBe(8_000);
});

it.each([0.4, 0.84])("fits a %f° strip tour using the warm per-target upload budgets", scan_amp => {
  const { clock, targets } = calibratedTriplet();
  const strip = targets[2];
  if (strip.program.kind !== "strip") throw new Error("Missing strip");
  strip.program.profile.scan_amp = scan_amp;
  const cameras = {
    L: { ...clock.cameras.L, readoutUs: 8_250, guardUs: 4_500, timedUs: 10_000 },
    R: { ...clock.cameras.R, readoutUs: 8_250, guardUs: 4_500, timedUs: 10_000 },
  };
  const roster = new TargetRoster();
  roster.sync(targets);
  const loop = new VisitLoop(roster, new TargetPredictor(), {
    ...clock, cameras, preparationUs: 20_000, autoReorder: () => true,
    uploadPreparationUs: target => target.id === "B" ? 9_000 : 6_000,
  });
  let nowUs = 0, precedingCloseUs = 0;
  const turns = Array.from({ length: 18 }, () => {
    const turn = planned(loop, nowUs);
    nowUs = Math.max(turn.schedule.startUs, precedingCloseUs) + 500;
    precedingCloseUs = turn.schedule.nextPrevious.L!.endUs;
    return turn;
  });
  for (const [i, { target, schedule, motion }] of turns.entries()) {
    if (i === 0) continue;
    const previous = turns[i - 1];
    expect(motion.peakSlewVoltsPerMs).toBeLessThanOrEqual(clock.motion.maxSlewVoltsPerMs);
    if (schedule.directHandoff) {
      expect(schedule.startUs).toBe(previous.schedule.startUs + previous.motion.handoff.tOffsetUs);
      expect(motion.samples[0].angles).toEqual(previous.motion.handoff.position);
    }
    if (target.program.kind === "ring") expect(schedule.phaseWaitUs).toBe(0);
  }
});

it.each([false, true])("waits for a fresh prediction if an early transfer cannot use the current track (stale %s)", async stale => {
  const predictor = new TargetPredictor(), roster = new TargetRoster();
  roster.add(target("object"));
  const strip = roster.add({
    ...target("strip"), eyes: "L", autoSelected: true,
    program: { kind: "strip", profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear" } },
    location: { kind: "track", roi: { x: 0, y: 0, width: 32, height: 32 },
      aimOffset: { x: 0, y: 0 }, maxAgeUs: 100_000, maxSpeedRadS: 0.5 },
  });
  const slow = { ...camera, overlap: false, readoutUs: 160_000 };
  const loop = new VisitLoop(roster, predictor, { ...demoRig(), preparationUs: 3_000,
    cameras: { L: slow, R: camera } });
  const prev = planned(loop);
  const update = (atUs: number) => predictor.observe(strip,
    { atUs, generation: strip.generation, status: "tracked", center: { x: 0, y: 0 } });
  if (stale) update(-100_000);
  const observations: number[] = [];
  const next = await loop.prepareRolling(prev.schedule.startUs, async planAtUs => {
    observations.push(planAtUs);
    if (planAtUs > 100_000) update(planAtUs - 1_000);
    return planAtUs;
  });
  expect(next).toMatchObject({ kind: "planned", forecast: { observationAgeUs: 1_000 } });
  expect(observations[0]).toBeLessThan(20_000);
  expect(observations.at(-1)).toBeGreaterThan(100_000);
});

it("holds the dedicated eye during the other camera's visit and follows the ring during exposure", () => {
  const roster = new TargetRoster();
  roster.add({ ...target("ring"), eyes: "L", location: { kind: "fixed", angle: { x: 0, y: 0 } },
    program: { kind: "ring", autoTiming: true,
      profile: { ...DEFAULT_VISIT_SCAN, scan_amp: 0.1 } } });
  roster.add({ ...target("object"), eyes: "R" });
  const loop = new VisitLoop(roster, new TargetPredictor(), { ...rig, entryUs: 18000, exitUs: 6000, triggerDelayUs: 5350 });
  const first = planned(loop), other = planned(loop), second = planned(loop);
  const held = first.motion.samples.at(-1)!.left;
  expect(other.motion.samples.every(s => s.left.x === held.x && s.left.y === held.y)).toBe(true);
  const radius = 200 * 0.1 * Math.PI / 180;
  const [exposure] = second.schedule.markers;
  const exposed = second.motion.samples.filter(({ tOffsetUs }) =>
    tOffsetUs >= exposure.tOffsetUs && tOffsetUs <= exposure.tOffsetUs + exposure.pulseUs);
  let last = exposed[0].left;
  for (const { left } of exposed) {
    expect(Math.hypot(left.x, left.y)).toBeCloseTo(radius, 9);
    expect(last.x * left.y - last.y * left.x).toBeGreaterThanOrEqual(-1e-10);
    last = left;
  }
  expect(second.motion.samples[0].left).toEqual(held);
});
