// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { VisitLoop } from "@modules/multi-fovea/planner/loop";
import { optimizeTourOrder, orderPass, simulateTourOrder } from "@modules/multi-fovea/planner/order";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { calibratedRig, rigTargets } from "@modules/multi-fovea/planner/rig";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster, type PassEntry, type TargetDefinition } from "@modules/multi-fovea/planner/targets";

function setup(definitions: TargetDefinition[]) {
  const rig = { ...demoRig(), entryUs: 18_000, exitUs: 6_000, triggerDelayUs: 5350,
    runOriginUs: 1200, kinetics: { ringLeadUs: 3000 } };
  const roster = new TargetRoster();
  for (const target of definitions) roster.add(target);
  return { entries: roster.openPass(), roster, predictor: new TargetPredictor(), rig, nowUs: 1200,
    initial: rig.initial };
}

function permutations(entries: readonly PassEntry[]): PassEntry[][] {
  if (!entries.length) return [[]];
  return entries.flatMap(e => permutations(entries.filter(f => e !== f)).map(rest => [e, ...rest]));
}

it("forecasts mixed passes and selects the lexicographically cheapest small tour", () => {
  const targets = demoTargets(true);
  for (const [i, target] of targets.entries()) {
    target.location = { kind: "fixed", angle: { x: 0.01 * (i - 1), y: 0 } };
    target.distanceMm = null;
    if (target.program.kind !== "object") {
      target.program.profile.scan_phase = 0.7 * Math.PI;
    }
  }
  const input = setup(targets);
  const plans = permutations(input.entries).map(entries => ({ entries, ...simulateTourOrder({ ...input, entries }) }));
  plans.sort((a, b) => a.skipped - b.skipped || a.durationUs - b.durationUs ||
    a.angularTravelRad - b.angularTravelRad || a.peakAccelerationRadS2 - b.peakAccelerationRadS2);
  const best = optimizeTourOrder(input);
  expect(best).toMatchObject({ method: "exhaustive", candidates: 6, order: plans[0].entries, skipped: 0,
    durationUs: plans[0].durationUs, angularTravelRad: plans[0].angularTravelRad,
    peakAccelerationRadS2: plans[0].peakAccelerationRadS2 });
  const ring = best.visits.find(v => v.entry.id === targets[1].id);
  if (!ring || !("schedule" in ring)) throw Error("Missing planned ring");
  const { phaseWaitUs, markers } = ring.schedule;
  expect(phaseWaitUs).toBe(0);
  expect(markers[0].pulseUs).toBe(20_000);
  input.roster.reorder(best.order.map(entry => entry.id));
  const loop = new VisitLoop(input.roster, input.predictor, input.rig);
  for (const v of best.visits) {
    if (!("schedule" in v)) throw Error("Missing forecast schedule");
    expect(loop.next(input.nowUs)).toMatchObject({ kind: "planned", target: { id: v.entry.id }, schedule: v.schedule });
  }
});

it("trades time for angular travel and reproduces both forecasts in the visit loop", () => {
  const targets = rigTargets();
  for (const [i, t] of targets.entries()) {
    t.eyes = "L";
    t.autoEye = false;
    t.location = { kind: "fixed", angle: { x: [.015, .005, -.005][i], y: 0 } };
    if (t.program.kind !== "object") {
      t.program.profile.scan_phase = 255 * Math.PI / 180;
    }
  }
  const input = setup(targets);
  const run = (orderMetrics?: readonly ("durationUs" | "angularTravelRad")[]) => {
    const rig = { ...input.rig, preparationUs: 20_000, objectSettleUs: 8000, autoReorder: () => true, orderMetrics };
    const forecast = optimizeTourOrder({ ...input, rig });
    const loop = new VisitLoop(input.roster, input.predictor, rig);
    for (const visit of forecast.visits) {
      if (!("schedule" in visit)) throw new Error(visit.reason);
      expect(loop.next(input.nowUs)).toMatchObject({
        kind: "planned", target: { id: visit.entry.id }, schedule: visit.schedule,
      });
    }
    return forecast;
  };
  const fastest = run(), shortest = run(["angularTravelRad", "durationUs"]);
  expect(fastest.durationUs).toBeLessThan(shortest.durationUs);
  expect(shortest.angularTravelRad).toBeLessThan(fastest.angularTravelRad);
});

it("bounds larger searches and retains the original route as a candidate", () => {
  const [base] = demoTargets(true);
  const input = setup(Array.from({ length: 8 }, (_, i) => ({
    ...base, id: String(i), location: { kind: "fixed", angle: { x: (i % 2 ? i : -i) * 0.01, y: 0 } },
  })));
  const ordered = optimizeTourOrder(input), original = simulateTourOrder(input);
  expect(ordered).toMatchObject({ method: "bounded", skipped: 0 });
  expect(ordered.candidates).toBeLessThan(20);
  expect(ordered.durationUs).toBeLessThanOrEqual(original.durationUs);
  expect(ordered.order.map(e => e.id).sort()).toEqual(input.entries.map(e => e.id).sort());
});

it("keeps initial mirror velocity when a forecast starts with a skipped visit", () => {
  const [base] = demoTargets(true);
  const input = setup([
    { ...base, id: "unseen", location: { kind: "track", roi: { x: 0, y: 0, width: 32, height: 32 },
      aimOffset: { x: 0, y: 0 }, maxAgeUs: 100_000, maxSpeedRadS: 0.5 } },
    { ...base, id: "hold", distanceMm: null, location: { kind: "fixed", angle: { x: 0, y: 0 } } },
  ]);
  const initialVelocity = { left: { x: 0.2, y: 0 }, right: { x: 0, y: 0 } };
  const moving = simulateTourOrder({ ...input, initialVelocity });
  const direct = simulateTourOrder({ ...input, entries: input.entries.slice(1), initialVelocity });
  expect(moving.skipped).toBe(1);
  expect(moving.angularTravelRad).toBeGreaterThan(0);
  expect(moving.angularTravelRad).toBe(direct.angularTravelRad);
  expect(moving.peakAccelerationRadS2).toBe(direct.peakAccelerationRadS2);
});

it("uses the live voltage compiler when a forecast passes near the slew limit", () => {
  const [, ring] = demoTargets(true);
  if (ring.program.kind !== "ring") throw Error("Missing ring fixture");
  ring.location = { kind: "fixed", angle: { x: 0, y: 0 } };
  ring.distanceMm = null;
  ring.program.autoTiming = true;
  ring.program.profile.scan_amp = 0.28;
  ring.program.profile.scan_axis_deg = 30;
  const input = setup([ring]);
  const volts = ({ x, y }: { x: number; y: number }) => ({ x: x * 1000, y: y * 1000 });
  const rig = { ...calibratedRig({ L: volts, R: volts }, 200, input.rig.cameras),
    triggerDelayUs: input.rig.triggerDelayUs, kinetics: input.rig.kinetics };
  const forecast = simulateTourOrder({ ...input, rig });
  const live = new VisitLoop(input.roster, input.predictor, rig).next(input.nowUs);
  expect(live).toMatchObject({ kind: "skipped", reason: expect.stringMatching(/slew/) });
  expect(forecast.skipped).toBe(1);
  expect(forecast.visits[0]).toMatchObject({ reason: expect.stringMatching(/slew/) });
});

it("returns a complete live order and keeps the original when scoring times out", () => {
  const [base] = rigTargets();
  const input = setup([.016, -.032, 0, .032].map((x, i) => ({
    ...base, id: String(i), location: { kind: "fixed", angle: { x, y: 0 } },
  })));
  const rig = { ...input.rig, orderMetrics: ["angularTravelRad"] as const };
  const calculate = () => orderPass(input.entries, input.roster, input.predictor, rig, input.initial,
    input.nowUs, undefined, true);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    const ordered = calculate();
    expect(ordered).toEqual(optimizeTourOrder({ ...input, rig }).order);
    expect(ordered).not.toEqual(input.entries);
    clock.mockReturnValueOnce(0).mockReturnValue(9);
    expect(calculate()).toBe(input.entries);
  } finally {
    clock.mockRestore();
  }
});

it("keeps the last accepted splice when a track expires and includes the terminal brake in a finite forecast", () => {
  const [object, ring, strip] = rigTargets();
  const input = setup([ring, { ...object, location: { kind: "track", roi: { x: 0, y: 0, width: 32, height: 32 },
    aimOffset: { x: 0, y: 0 }, maxAgeUs: 20_000, maxSpeedRadS: 0.5 } }, strip]);
  const target = input.roster.get(object.id)!;
  input.predictor.observe(target, { generation: target.generation, atUs: input.nowUs,
    status: "tracked", center: { x: 0, y: 0 } });
  const forecast = simulateTourOrder(input);
  const loop = new VisitLoop(input.roster, input.predictor, input.rig);
  const first = loop.next(input.nowUs), stale = loop.next(input.nowUs), next = loop.next(input.nowUs);
  expect(stale).toMatchObject({ kind: "skipped", reason: "Track expires before the visit finishes" });
  expect(forecast.visits[1]).toMatchObject({ entry: { id: target.id }, reason: "Track expires before the visit finishes" });
  expect(forecast.skipped).toBe(1);
  if (first?.kind !== "planned" || next?.kind !== "planned") throw Error("Missing fixed visit");
  expect(forecast.visits[2]).toMatchObject({ schedule: next.schedule });
  expect(next.schedule.directHandoff).toBe(true);
  expect(next.schedule.startUs).toBe(first.schedule.startUs + first.motion.handoff.tOffsetUs);
  expect(forecast.durationUs).toBe(next.schedule.endUs - input.nowUs);
});

it("holds the accepted mixed order through aim and clock jitter while tracking the new positions", async () => {
  const input = setup(rigTargets());
  const rig = { ...input.rig, preparationUs: 20_000, objectSettleUs: 8_000, autoReorder: () => true };
  const loop = new VisitLoop(input.roster, input.predictor, rig);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  let nowUs = input.nowUs;
  try {
    let first: string[] | undefined;
    for (const jitter of [0, .0004, -.0006, .0008, -.0003]) {
      const object = input.roster.get("A")!;
      const angle = { x: -.004 + jitter, y: 0 };
      input.roster.update(object.id, object.revision, { location: { kind: "fixed", angle } });
      const strip = input.roster.get("C")!;
      const { program } = strip;
      if (program.kind !== "strip" || !program.autoAxis) throw Error("Expected automatic strip");
      input.roster.update(strip.id, strip.revision, {
        program: { ...program, profile: { ...program.profile, scan_axis_deg: jitter * 10000 } },
      });
      const ids: string[] = [];
      for (let i = 0; i < input.entries.length; i++) {
        const turn = await loop.prepareRolling(nowUs, async t => t);
        if (turn?.kind !== "planned") throw Error(turn?.reason);
        loop.accept(turn);
        nowUs = turn.schedule.startUs + 100 + Math.round(jitter * 1e5);
        ids.push(turn.target.id);
        if (turn.target.id === "A") expect(turn.motion.handoff.position.left.x).toBeCloseTo(angle.x, 8);
      }
      first ??= ids;
      expect(ids).toEqual(first);
    }
  } finally {
    clock.mockRestore();
  }
});

it("retains a complete live order on timeout, then responds to cumulative displacement and list changes", async () => {
  const [base] = rigTargets();
  const input = setup([.02, .001, 0].map((x, i) => ({
    ...base, id: String(i), location: { kind: "fixed", angle: { x, y: 0 } },
  })));
  const rig = { ...input.rig, autoReorder: () => true, orderMetrics: ["angularTravelRad"] as const };
  const loop = new VisitLoop(input.roster, input.predictor, rig);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  async function pass() {
    const ids = [];
    for (const _ of input.roster.openPass()) {
      const turn = await loop.prepareRolling(input.nowUs, async t => t);
      if (turn?.kind !== "planned") throw Error(turn?.reason);
      loop.accept(turn);
      ids.push(turn.target.id);
    }
    return ids;
  }
  try {
    const first = await pass();
    expect(first).toEqual(["2", "1", "0"]);
    for (const x of [0, -.001, -.002]) {
      input.roster.update("1", input.roster.get("1")!.revision, { location: { kind: "fixed", angle: { x, y: 0 } } });
      if (x === -.001) clock.mockReturnValueOnce(0).mockReturnValue(9);
      else clock.mockReturnValue(0);
      if (x === -.002) expect(await pass()).toEqual(["0", "2", "1"]);
      else expect(await pass()).toEqual(first);
    }
    input.roster.remove("0", input.roster.get("0")!.revision);
    expect(await pass()).toEqual(["1", "2"]);
  } finally {
    clock.mockRestore();
  }
});

it("moves a track ahead of the incumbent when its unchanged aim would expire in the second slot", () => {
  const [base] = rigTargets();
  base.location = { kind: "fixed", angle: { x: 0, y: 0 } };
  const input = setup([base, { ...base, id: "tracked", location: { kind: "track",
    roi: { x: 0, y: 0, width: 32, height: 32 }, aimOffset: { x: 0, y: 0 }, maxAgeUs: 100_000, maxSpeedRadS: .5 } }]);
  const target = input.roster.get("tracked")!;
  input.predictor.observe(target, { generation: target.generation, atUs: input.nowUs,
    status: "tracked", center: { x: .02, y: 0 } });
  const loop = new VisitLoop(input.roster, input.predictor, { ...input.rig, autoReorder: () => true, orderMetrics: ["angularTravelRad"] });
  for (const [now, id] of [[input.nowUs, base.id], [input.nowUs, target.id],
    [70_000, target.id], [70_000, base.id]] as const) {
    expect(loop.next(now)).toMatchObject({ kind: "planned", target: { id } });
  }
});

it("resets the movement reference after retaining a close call and tolerates tracker reseeding", () => {
  const [base] = rigTargets();
  const roi = { x: 0, y: 0, width: 32, height: 32 };
  const input = setup([
    { ...base, location: { kind: "track", roi, aimOffset: { x: 0, y: 0 }, maxAgeUs: 100_000, maxSpeedRadS: .5 } },
    { ...base, id: "far", location: { kind: "fixed", angle: { x: .01, y: 0 } } },
  ]);
  const rig = { ...input.rig, autoReorder: () => true, orderMetrics: ["angularTravelRad"] as const };
  const loop = new VisitLoop(input.roster, input.predictor, rig);
  let target = input.roster.get(base.id)!;
  for (const [i, x] of [.001, .0048, .0049, .0051].entries()) {
    const atUs = input.nowUs + i * 120_000;
    // From .010, visiting .015 before .0048 saves only 1.3% of the travel.
    if (i === 1) input.roster.update("far", input.roster.get("far")!.revision,
      { location: { kind: "fixed", angle: { x: .015, y: 0 } } });
    if (i === 3) target = input.roster.reseed(target.id, target.revision, { ...roi, x: 1 });
    input.predictor.observe(target, { generation: target.generation, atUs, status: "tracked", center: { x, y: 0 } });
    expect(loop.next(atUs)).toMatchObject({ kind: "planned", target: { id: target.id }, estimate: { center: { x } } });
    expect(loop.next(atUs)).toMatchObject({ kind: "planned", target: { id: "far" } });
  }
});
