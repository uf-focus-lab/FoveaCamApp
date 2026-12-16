// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { describe, expect, it } from "vitest";
import type { VisitTurn } from "@modules/multi-fovea/planner/loop";
import { demoRig, demoTargets, runSimulation, SimulationClock } from "@modules/multi-fovea/planner/simulation";
import { DEFAULT_VISIT_SCAN } from "@modules/multi-fovea/planner/scan";
import { ledTrace, benchAngle, benchObservation, benchTargets, parallax, position } from "@modules/multi-fovea/simulator/bench";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { compileStaticTour } from "@modules/multi-fovea/planner/tour";

function planned(turn: VisitTurn | null) {
  if (turn?.kind !== "planned") throw new Error(turn?.reason ?? "Missing turn");
  return turn;
}

it("only spreads the point LED around a ring in the scanning fovea", () => {
  const point = [{ x: 0, y: 0 }];
  const scan = { ...DEFAULT_VISIT_SCAN, scan_amp: .84 };
  expect(ledTrace("C", scan)).toEqual(point);
  expect(ledTrace("L")).toEqual(point);
  const ring = ledTrace("R", scan);
  expect(ring.length).toBeGreaterThan(48);
  const radii = ring.map(p => Math.hypot(Math.atan(p.x / 3199), Math.atan(p.y / 3165)));
  expect(Math.min(...radii)).toBeCloseTo(.84 * Math.PI / 180, 7);
  expect(Math.max(...radii)).toBeCloseTo(.84 * Math.PI / 180, 7);
});

describe("Multi Tracking mixed pass", () => {
  it("retains all three visits and the full linear exposure with measured trigger lag", () => {
    const rig = { ...demoRig(), triggerDelayUs: 5350, exitUs: 6000 };
    const targets = demoTargets(true);
    for (const { program } of targets) if (program.kind !== "object") program.autoTiming = true;
    const turns = runSimulation(rig, targets, 2).map(planned);
    expect(turns.map(t => t.target.id)).toEqual(["A", "B", "C", "A", "B", "C"]);
    const { schedule, motion } = turns[2];
    const [marker] = schedule.markers;
    expect(marker.pulseUs).toBe(20_000);
    const close = marker.tOffsetUs + marker.pulseUs;
    expect(close).toBe(schedule.endUs - schedule.startUs - 2000);
    expect(motion.samples.some(s => s.tOffsetUs === close)).toBe(true);
  });

  it("replays the mixed pass with timestamped, moving supports and calibrated trajectories", () => {
    const turns = runSimulation(demoRig(), demoTargets(), 2).map(planned);
    expect(turns.map(t => t.schedule.startUs)).toEqual([0, 8_000, 42_000, 80_000, 90_000, 124_000]);
    const [a, b, c, next] = turns;
    expect([a, b, c].flatMap(({ schedule }) => schedule.markers.map(m => [
      m.cameras, schedule.startUs + m.tOffsetUs, m.pulseUs,
    ]))).toEqual([
      [["L", "R"], 6_000, 2_000],
      [["L"], 22_000, 20_000],
      [["R"], 60_000, 20_000],
    ]);
    expect(a.estimate).toMatchObject({ frameId: "wide:0", generation: a.target.generation });
    expect(a.estimate!.velocity.x).toBeGreaterThan(0);
    expect(b.estimate).toBeUndefined();
    expect(c.estimate).toMatchObject({ frameId: "wide:1", targetId: "C" });
    expect(next.estimate!.center!.x).toBeGreaterThan(a.estimate!.center!.x);
    for (const [i, turn] of turns.slice(1).entries()) {
      const previous = turns[i];
      const { tOffsetUs } = previous.motion.handoff;
      expect(turn.schedule.directHandoff).toBe(true);
      expect(turn.schedule.startUs).toBe(previous.schedule.startUs + tOffsetUs);
      expect(turn.motion.samples[0]).toEqual({ ...previous.motion.samples.find(p => p.tOffsetUs === tOffsetUs), tOffsetUs: 0 });
    }
    expect(runSimulation(demoRig(), demoTargets(), 1).map(planned)).toEqual([a, b, c]);
  });

  it("settles into repeatable strip slots at 80 ms per pass", () => {
    const visits = runSimulation(demoRig(), demoTargets(), 3).map(planned).filter(t => t.target.id === "C");
    expect(visits.map(v => v.schedule.waveformUs)).toEqual([60_000, 140_000, 220_000]);
    expect(visits.every(v => v.schedule.entryUs > demoRig().entryUs)).toBe(true);
  });

  it("samples the last wide observation before the planning deadline of a moving ring", () => {
    const [moving, ring] = demoTargets();
    if (ring.program.kind !== "ring") throw new Error("Missing ring");
    ring.location = moving.location;
    ring.program.profile.scan_hz = 10;
    const [first, second] = runSimulation(demoRig(), [ring], 2).map(planned);
    for (const { schedule, estimate } of [first, second]) {
      expect(schedule.phaseWaitUs).toBe(0);
      const frame = Math.floor((schedule.planAtUs + .5) * 30 / 1e6);
      expect(estimate?.atUs).toBe(Math.round(frame * 1e6 / 30));
    }
    expect(second.schedule.startUs).toBe(first.schedule.startUs + first.motion.handoff.tOffsetUs);
  });

  it("waits for a new wide frame after a skipped pass so motion can return within limits", () => {
    const rig = demoRig();
    rig.motion.voltageLimit = 82;
    rig.motion.A2V.L = p => ({ x: 1000 * p.x, y: 1000 * p.y });
    const [moving] = demoTargets();
    moving.distanceMm = null;
    moving.eyes = "L";
    const [first, second] = runSimulation(rig, [moving], 2);
    expect(first).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/voltage/) });
    expect(planned(second)).toMatchObject({ pass: 2, estimate: { frameId: "wide:1" } });
  });

  it("reproduces the static proof table when the two moving supports are fixed", () => {
    const targets = demoTargets(true);
    const rig = { ...demoRig(), directHandoff: false };
    const roster = new TargetRoster();
    for (const target of targets) roster.add(target);
    const { spec, visits } = compileStaticTour(roster, rig);
    expect(spec.periodUs).toBe(100_000);
    expect(visits).toEqual(runSimulation(rig, targets, 2).slice(3));
  });

  it("applies edits to upcoming targets, admitting new IDs and order at the pass boundary", () => {
    const drafts = demoTargets();
    const clock = new SimulationClock(demoRig(), drafts);
    const first = planned(clock.next());
    const [object, , strip] = drafts;
    strip.eyes = "stereo";
    const next = [{ ...object, id: "D" }, object, strip];
    clock.sync(next);
    clock.sync(structuredClone(next));
    expect(clock.next()).toMatchObject({ kind: "skipped", pass: 1, targetId: "B" });
    const third = planned(clock.next());
    expect(third.schedule.markers[0].cameras).toEqual(["L", "R"]);
    expect(third.target.revision).toBe(2);
    expect(third.estimate?.generation).toBe(1);
    expect(third.schedule.startUs).toBe(first.schedule.startUs + first.motion.handoff.tOffsetUs);
    const added = planned(clock.next());
    expect(added).toMatchObject({ pass: 2, visit: 4, target: { id: "D", revision: 1 } });
    expect(added.estimate?.atUs).toBeGreaterThan(first.estimate!.atUs);
    expect(planned(clock.next()).target).toBe(first.target);
  });

  it("preserves the running pass on invalid edits and resumes an idle clock on the same wide frame", () => {
    const [object] = demoTargets();
    const second = { ...object, id: "B", eyes: "L" as const };
    const clock = new SimulationClock(demoRig(), [object, second]);
    const first = planned(clock.next());
    const added = { ...object, id: "D" };
    expect(() => clock.sync([added, { ...second, eyes: "R" }, { ...object, distanceMm: -1 }])).toThrow(/distance/);
    expect(planned(clock.next()).target).toMatchObject({ id: "B", eyes: "L", revision: 1 });
    clock.sync([]);
    expect(clock.next()).toBeNull();
    clock.sync([added]);
    const resumed = planned(clock.next());
    expect(resumed).toMatchObject({ visit: 3, pass: 2, estimate: { targetId: "D", frameId: "wide:0" } });
    expect(resumed.schedule.startUs).toBeGreaterThan(first.schedule.endUs);
    expect(() => clock.sync([object])).toThrow(/ID already used/);
  });

  it("returns a bounded list even with no feasible visits", () => {
    const rig = demoRig();
    rig.motion.voltageLimit = 0.01;
    const turns = runSimulation(rig, demoTargets(), 2);
    expect(turns).toHaveLength(6);
    expect(turns.every(t => t.kind === "skipped")).toBe(true);
    expect(runSimulation(rig, [], 2)).toEqual([]);
  });
});

it("keeps the optical bench tour aligned with the rendered stages across both reversals", () => {
  const rig = { ...demoRig(), observe: benchObservation };
  const turns = runSimulation(rig, benchTargets(), 90).map(planned);
  for (const turn of turns) {
    if (turn.target.location.kind === "fixed") continue;
    const at = turn.estimate!.atUs / 1e6;
    const station = turn.target.program.kind === "strip" ? "strip" : "chart";
    const truth = benchAngle(position(station, at));
    expect(turn.estimate!.center!.x).toBeCloseTo(truth.x, 4);
    expect(turn.estimate!.center!.y).toBeCloseTo(truth.y, 6);
  }
  expect(parallax("L", 5000, 5000)).toBe(0);
  expect(parallax("R", 3800, 5000)).toBeLessThan(0);
});
