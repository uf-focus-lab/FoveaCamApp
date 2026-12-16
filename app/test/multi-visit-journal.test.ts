// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { demoRig, demoTargets, SimulationClock } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { compileStaticTour } from "@modules/multi-fovea/planner/tour";

const directories: string[] = [];
async function filename() {
  const dir = await mkdtemp(join(tmpdir(), "visit-journal-"));
  directories.push(dir);
  return join(dir, "events.jsonl");
}
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function read(path: string) {
  return (await readFile(path, "utf8")).trim().split("\n").map(s => JSON.parse(s));
}

it("checkpoints MCU configuration and the last two reservations without leaking old runs", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const targets = demoTargets();
  const clock = new SimulationClock(demoRig(), targets);
  journal.event({ kind: "rolling", run: 42, dv: 0.003, bias: 100, runOriginUs: 1_000 });
  journal.roster(targets);
  for (let visit = 1; visit <= 3; visit++) {
    journal.turn(clock.next()!);
    journal.event({ kind: "reserved", run: 42, visit });
    if (visit < 3) {
      journal.event({ kind: "started", run: 42, visit });
      journal.event({ kind: "marker", run: 42, visit, marker: 0, triggerUs: 17_000 });
    }
  }
  const first = await filename();
  journal.start(first);
  await journal.stop();
  const [checkpoint] = await read(first);
  expect(checkpoint.rolling).toMatchObject({ run: 42, dv: 0.003, bias: 100 });
  expect(checkpoint.recentEvents).toMatchObject([
    { visit: 2, kind: "reserved" }, { visit: 2, kind: "started" },
    { visit: 2, kind: "marker", triggerUs: 17_000 }, { visit: 3, kind: "reserved" },
  ]);
  journal.event({ kind: "rolling", run: 43 });
  journal.event({ kind: "marker", run: 42, visit: 2 });
  const next = await filename();
  journal.start(next);
  await journal.stop();
  expect((await read(next))[0]).toMatchObject({
    rolling: { run: 43 }, targets: [], recentPlans: [], recentEvents: [],
  });
});

it("checkpoints the active camera timing without changing earlier marker budgets", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const rig = demoRig();
  const { cameras } = rig;
  const timed = { L: { ...cameras.L, overlap: true, timedUs: 10_000 },
    R: { ...cameras.R, overlap: true, timedUs: 10_000 } };
  journal.event({ kind: "rolling", run: 42, cameras, cameraMode: "TriggerWidth" });
  const turn = new SimulationClock(rig, demoTargets()).next()!;
  journal.turn(turn);
  journal.event({ kind: "marker", run: 42, visit: turn.visit, marker: 0 });
  journal.event({ kind: "camera-timing", run: 42, cameras: timed, cameraMode: "Timed", timedUs: 10_000 });
  const path = await filename();
  journal.start(path);
  await journal.stop();
  const [checkpoint] = await read(path);
  expect(checkpoint.rolling).toMatchObject({ run: 42, cameras: timed, cameraMode: "Timed", timedUs: 10_000 });
  expect(checkpoint.recentEvents[0].markerCameras).toEqual(cameras);
});

it("preserves the in-flight revision when target identity changes mid-pass", async () => {
  const journal = new VisitJournal({ source: "rolling", runId: "run1" });
  const targets = demoTargets();
  const clock = new SimulationClock(demoRig(), targets);
  journal.roster(targets);
  journal.turn(clock.next()!);
  journal.turn(clock.next()!);

  const path = await filename();
  journal.start(path);
  const next = [targets[0], { ...targets[1], id: "D" }];
  clock.sync(next);
  journal.roster(next);
  journal.event({ kind: "marker", visit: 2, marker: 0, atUs: 16_000 });
  journal.turn(clock.next()!);
  journal.turn(clock.next()!);
  journal.turn(clock.next()!);
  await journal.stop();

  const [header, edit, late, skipped, , replacement] = await read(path);
  expect(header).toMatchObject({
    source: "rolling", runId: "run1", seq: 4, watermark: 3,
    recentPlans: [{ visit: 1 }, { visit: 2, target: { id: "B", revision: 1 } }],
  });
  expect(header.recentPlans[1].motion.samples.length).toBeGreaterThan(1);
  expect(edit).toMatchObject({ kind: "roster", removed: ["B", "C"] });
  expect(late).toMatchObject({ visit: 2, marker: 0 });
  expect(skipped).toMatchObject({ kind: "skipped", targetId: "C" });
  expect(replacement).toMatchObject({ pass: 2, target: { id: "D", label: targets[1].label } });
});

it("preserves the actual tour, aggregate controller evidence and unknown image joins", async () => {
  const roster = new TargetRoster();
  for (const target of demoTargets(true)) roster.add(target);
  const tour = compileStaticTour(roster, demoRig());
  const journal = new VisitJournal({ source: "rig", metadata: { firmware: "2.5" } });
  const path = await filename();
  const ns = 9_123_456_789_123_457n;
  journal.start(path);
  journal.tour(tour);
  journal.event({ kind: "trigger", cycle: 0, marker: 0, tExposure: ns });
  journal.event({ kind: "image", eye: "R", atNs: ns + 2n, association: null, reason: "unverified clock" });
  await journal.stop("failed", { reason: "missing strobe" });
  const [, table, marker, image, , footer] = await read(path);
  expect(table.tour.spec).toEqual(tour.spec);
  expect(table.tour.labels.map((l: { targetId: string }) => l.targetId)).toEqual(["A", "B", "C"]);
  expect(marker.tExposure).toBe(ns.toString());
  expect(image).toMatchObject({ atNs: (ns + 2n).toString(), association: null });
  expect(footer).toMatchObject({ kind: "end", status: "failed", counts: { image: 1, trigger: 1 } });
});

it("admits only final writer notices after cutoff and keeps separate recording identities", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const a = await filename(), b = await filename();
  journal.start(a);
  journal.cutoff();
  journal.event({ kind: "wide-controls", key: "fps" });
  journal.recorded("left", 0, 45n, 50n);
  await journal.stop("stopped");
  journal.start(b);
  await journal.stop();
  const first = await read(a), second = await read(b);
  expect(first.map(event => event.kind)).toEqual(["checkpoint", "cutoff", "recorded", "end"]);
  expect(first[2]).toMatchObject({ frameSeq: 0, tNs: "45", logTimeNs: "50", association: null });
  expect(second[0].runId).toBe(first[0].runId);
  expect(second[0].recordingId).not.toBe(first[0].recordingId);
  expect(second[0].seq).toBe(first.at(-1).seq + 1);
});

it("joins each calibrated TriggerWidth edge to a unique saved frame through cutoff and reports stereo skew", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const clock = new SimulationClock(demoRig(), demoTargets(true));
  const offsetNs = 9_123_456_789_123_457n;
  journal.setRollingClock({ offsetNs, toleranceUs: 500, maxSkewUs: 100 });
  journal.event({ kind: "rolling", run: 8, cameras: demoRig().cameras });
  const turn = clock.next()!;
  if (turn.kind !== "planned") throw new Error(turn.reason);
  const leftGain = { requestedGainDb: 16, physicalGainDb: 4, digitalGainDb: 12 };
  const rightGain = { requestedGainDb: 12, physicalGainDb: 12, digitalGainDb: 0 };
  journal.turn({ ...turn, gain: { L: leftGain, R: rightGain } });
  const path = await filename();
  const endNs = offsetNs + 14_003_000n;
  journal.start(path);
  journal.recorded("left", 91, endNs + 30_000n, endNs + 5_000_000n);
  journal.event({ kind: "marker", status: 0, run: 8, visit: 1, marker: 0, triggerUs: 12_000, triggerEndUs: 14_003,
    edges: { L: { riseUs: 12_040, fallUs: 14_050 }, R: { riseUs: 12_043, fallUs: 14_048 } } });
  journal.setRollingClock({ offsetNs: offsetNs + 2_000_000n, toleranceUs: 500, maxSkewUs: 100 });
  journal.cutoff();
  expect(journal.awaitingReadout()).toBe(true);
  journal.recorded("right", 12, endNs - 21_000n, endNs + 6_000_000n);
  expect(journal.awaitingReadout()).toBe(false);
  await journal.stop();
  const rows = await read(path);
  expect(rows.filter(e => e.kind === "association")).toMatchObject([
    { targetId: "A", revision: 1, stream: "left", frameSeq: 91, residualUs: 30, gain: leftGain, triggerEndNs: String(endNs) },
    { targetId: "A", revision: 1, stream: "right", frameSeq: 12, residualUs: -21, gain: rightGain },
  ]);
  expect(rows.find(e => e.kind === "stereo")).toMatchObject({ paired: true, skewUs: 3 });
});

it("joins the active visit after its successor is replanned", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const clock = new SimulationClock(demoRig(), demoTargets(true));
  const offsetNs = 1_000_000n;
  journal.setRollingClock({ offsetNs, toleranceUs: 500, maxSkewUs: 100 });
  journal.event({ kind: "rolling", run: 8, cameras: demoRig().cameras });
  const path = await filename();
  journal.start(path);
  journal.turn(clock.next()!);
  journal.event({ kind: "started", run: 8, visit: 1 });
  journal.turn(clock.next()!);
  journal.event({ kind: "upload-retry", run: 8, visit: 2 });
  journal.turn(clock.next()!);
  journal.event({ kind: "marker", status: 0, run: 8, visit: 1, marker: 0,
    triggerUs: 12_000, triggerEndUs: 14_000,
    edges: { L: { riseUs: 12_040, fallUs: 14_050 }, R: { riseUs: 12_043, fallUs: 14_048 } } });
  journal.recorded("left", 91, 15_000_000n, 20_000_000n);
  journal.recorded("right", 12, 15_000_000n, 21_000_000n);
  await journal.stop();
  const rows = await read(path);
  expect(rows.filter(row => row.kind === "association")).toMatchObject([
    { visit: 1, stream: "left", frameSeq: 91 },
    { visit: 1, stream: "right", frameSeq: 12 },
  ]);
  expect(rows.find(row => row.kind === "stereo")).toMatchObject({ visit: 1, paired: true });
});

it("joins a full stereo recorder backlog plus one poll interval during final drain", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const rig = demoRig();
  const plan = new SimulationClock(rig, demoTargets(true)).next()!;
  if (plan.kind !== "planned") throw new Error(plan.reason);
  const offsetNs = 1_000_000n;
  journal.setRollingClock({ offsetNs, toleranceUs: 500, maxSkewUs: 100 });
  journal.event({ kind: "rolling", run: 8, cameras: rig.cameras });
  const path = await filename();
  journal.start(path);

  // Allow a full 32-frame queue per eye and 24 more stereo notices between polls.
  const triggerEnds = Array.from({ length: 56 }, (_, i) => 16_667 * (i + 1));
  for (const [i, triggerEndUs] of triggerEnds.entries()) {
    const visit = i + 1;
    const triggerUs = triggerEndUs - 2_000;
    const edge = { riseUs: triggerUs + 20, fallUs: triggerEndUs + 20 };
    journal.turn({ ...plan, visit });
    journal.event({ kind: "marker", status: 0, run: 8, visit, marker: 0, triggerUs, triggerEndUs,
      edges: { L: edge, R: edge } });
  }
  journal.cutoff();
  for (const [seq, triggerEndUs] of triggerEnds.entries()) {
    const tNs = offsetNs + BigInt(triggerEndUs) * 1_000n;
    journal.recorded("left", seq, tNs, tNs + 5_000_000n);
    journal.recorded("right", seq, tNs, tNs + 5_000_000n);
  }
  await journal.stop();

  const rows = await read(path);
  expect(rows.filter(e => e.kind === "stereo" && e.paired)).toHaveLength(triggerEnds.length);
  expect(rows.filter(e => e.kind === "association").map(e => e.frameSeq)).toEqual(
    triggerEnds.flatMap((_, seq) => [seq, seq]));
});

it("ends a missing readout wait at the per-eye guard and ignores post-cutoff triggers", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const rig = demoRig();
  rig.cameras.R.guardUs = 2_000;
  const clock = new SimulationClock(rig, demoTargets(true));
  journal.setRollingClock({ offsetNs: 0n, toleranceUs: 500, maxSkewUs: 100 });
  journal.event({ kind: "rolling", run: 8, cameras: rig.cameras });
  journal.turn(clock.next()!);
  const path = await filename();
  journal.start(path);
  const now = vi.spyOn(process.hrtime, "bigint").mockReturnValue(1_000_000n);
  try {
    const marker = { kind: "marker", status: 0, run: 8, visit: 1, marker: 0, triggerUs: 12_000, triggerEndUs: 14_000,
      edges: { L: { riseUs: 12_040, fallUs: 14_050 }, R: { riseUs: 12_043, fallUs: 14_048 } } };
    journal.event(marker);
    journal.cutoff();
    now.mockReturnValue(12_000_000n);
    journal.event(marker);
    expect(journal.awaitingReadout()).toBe(true);
    now.mockReturnValue(13_000_000n);
    expect(journal.awaitingReadout()).toBe(false);
  } finally {
    now.mockRestore();
    await journal.stop();
  }
  const joins = (await read(path)).filter(row => row.kind === "association");
  expect(joins.map(row => row.frameSeq)).toEqual([null, null]);
});

it("keeps frames with an unverified gain out of recorded visit associations", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const clock = new SimulationClock(demoRig(), demoTargets(true));
  const invalidReason = "Camera gain was not ready before exposure";
  journal.setRollingClock({ offsetNs: 1_000_000n, toleranceUs: 500, maxSkewUs: 100 });
  journal.event({ kind: "rolling", run: 8, cameras: demoRig().cameras });
  journal.turn(clock.next()!);
  journal.event({ kind: "marker", run: 8, visit: 1, marker: 0, status: 0, invalidReason,
    triggerUs: 12_000, triggerEndUs: 14_000,
    edges: { L: { riseUs: 12_040, fallUs: 14_050 }, R: { riseUs: 12_043, fallUs: 14_048 } } });
  const path = await filename();
  journal.start(path);
  journal.recorded("left", 1, 15_000_000n, 15_500_000n);
  journal.recorded("right", 2, 15_020_000n, 15_600_000n);
  await journal.stop();
  const rows = await read(path);
  expect(rows.filter(row => row.kind === "association")).toMatchObject([
    { frameSeq: null, stream: "left", reason: invalidReason },
    { frameSeq: null, stream: "right", reason: invalidReason },
  ]);
  expect(rows.find(row => row.kind === "stereo")).toMatchObject({ paired: false });
});

it("associates sequential stereo markers with the matching eye and actual shutter end", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const [target] = demoTargets(true);
  const clock = new SimulationClock(demoRig(), [
    { ...target, program: { kind: "object", exposureUs: 2_000, rightExposureUs: 4_000 } },
  ]);
  const planned = clock.next()!;
  if (planned.kind !== "planned") throw new Error(planned.reason);
  const offsetNs = 9_000_000n;
  journal.setRollingClock({ offsetNs, toleranceUs: 500, maxSkewUs: 100 });
  journal.event({ kind: "rolling", run: 8 });
  journal.turn(planned);
  const path = await filename();
  journal.start(path);
  for (const [marker, { tOffsetUs, pulseUs, cameras: [eye] }] of planned.schedule.markers.entries()) {
    const triggerUs = planned.schedule.startUs + tOffsetUs;
    const triggerEndUs = triggerUs + pulseUs + 20;
    const tNs = offsetNs + BigInt(triggerEndUs) * 1000n;
    journal.recorded(eye === "L" ? "left" : "right", marker + 10, tNs, tNs + 1_000_000n);
    journal.event({ kind: "marker", status: 0, run: 8, visit: planned.visit, marker, triggerUs, triggerEndUs,
      edges: { [eye]: { riseUs: triggerUs + 40, fallUs: triggerEndUs + 40 } } });
  }
  await journal.stop();
  const rows = await read(path);
  expect(rows.filter(e => e.kind === "association")).toMatchObject([
    { targetId: "A", marker: 0, eye: "L", frameSeq: 10, residualUs: 0 },
    { targetId: "A", marker: 1, eye: "R", frameSeq: 11, residualUs: 0 },
  ]);
  expect(rows.some(e => e.kind === "stereo")).toBe(false);
});

it("does not invent a stereo pair when device times are ambiguous or missing at recording start", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const clock = new SimulationClock(demoRig(), demoTargets(true));
  journal.event({ kind: "rolling", run: 8 });
  journal.turn(clock.next()!);
  journal.setRollingClock({ offsetNs: 0n, toleranceUs: 500, maxSkewUs: 100 });
  journal.event({ kind: "marker", status: 0, run: 8, visit: 1, marker: 0, triggerUs: 12_000, triggerEndUs: 14_000,
    edges: { L: { riseUs: 12_040, fallUs: 14_050 }, R: { riseUs: 12_043, fallUs: 14_048 } } });
  const path = await filename();
  journal.start(path);
  journal.recorded("left", 1, 14_000_000n, 18_000_000n);
  journal.recorded("left", 2, 14_020_000n, 18_010_000n);
  journal.recorded("right", 1, 14_000_000n, 14_000_000n);
  await journal.stop();
  const rows = await read(path);
  expect(rows.filter(e => e.kind === "association")).toMatchObject([
    { eye: "L", frameSeq: null, reason: "ambiguous timestamp" },
    { eye: "R", frameSeq: null, reason: "no frame within tolerance" },
  ]);
  expect(rows.find(e => e.kind === "stereo")).toMatchObject({ paired: false });
});

it("keeps the applied mode and latest simulation separate at recording boundaries", async () => {
  const journal = new VisitJournal({ source: "rolling" });
  const baseline = { execution: "baseline", decision: { mode: "baseline", lpf: 120 } };
  const shadow = { ...baseline, decision: { mode: "qualified", revision: "pair", lpf: 120 }, comparison: { pass: 10 } };
  journal.setDynamics(shadow);
  const first = await filename();
  journal.start(first);
  journal.setDynamics(baseline);
  await journal.stop();
  const [checkpoint, revoke] = await read(first);
  expect(checkpoint.mirrorDynamics).toEqual(shadow);
  expect(revoke).toMatchObject({ kind: "mirror-dynamics", ...baseline });
  const second = await filename();
  journal.start(second);
  await journal.stop();
  expect((await read(second))[0].mirrorDynamics).toEqual(baseline);
});
