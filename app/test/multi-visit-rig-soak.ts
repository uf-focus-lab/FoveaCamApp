// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Explicit opt-in only. See Multi Tracking / Physical tour in the internal docs.

import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SerialPort } from "serialport";
import { expect, it } from "vitest";
import { steadyNowNs } from "core";
import { Camera, type Frame } from "core/Aravis";
import { Device, Protocol, type LogLevel } from "core/Controller";
import { getCameraKey } from "@lib/camera-config";
import { resolveBaseline } from "@lib/calibration-data";
import { BASELINE_LPF_HZ, channels, dac2volt, origin } from "@lib/controller-codec";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { loadConversions, tripleConfigPath } from "@orchestrator/calibration";
import { Controller, mcuUsToHostNs, validateTrajectorySpec, type TrajectoryFrameOutcome } from "@orchestrator/controller";
import { read } from "@orchestrator/store";
import { pingControllerOffset, setHostClock } from "@orchestrator/time-align";
import { decodeVisitEvent, probeVisits, type VisitEvent, type VisitTransport } from "@orchestrator/visit-controller";
import { runVisitPasses } from "@modules/multi-fovea/planner/rolling";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import type { PlannedVisit } from "@modules/multi-fovea/planner/loop";
import { heldPose, ramp } from "@modules/multi-fovea/planner/rig-poses";
import { armVisitCamera, restoreVisitCamera, snapshotVisitCamera } from "@modules/multi-fovea/planner/rig-cameras";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { calibratedMirrorTiming, type Eye } from "@modules/multi-fovea/planner/rig";
import { ROLLING_LIMITS } from "@modules/multi-fovea/planner/defaults";
import { staticTourLanes } from "./helpers/static-tour-lanes";
import { compileRigProof, joinRigFrames } from "./helpers/multi-rig-proof";
import { earliestTrigger, type PreviousExposure } from "@modules/multi-fovea/planner/schedule";

const serial = process.env.FOVEA_TOUR_CONTROLLER;
const mode = process.env.FOVEA_TOUR_RUN;
const handoff = mode === "handoff";
const rolling = mode === "rolling" || mode === "rolling-record" || mode === "live" || handoff;
const eyes = ["L", "R"] as const;

async function probePort() {
  const selected = (await SerialPort.list()).find(p => p.serialNumber === serial && (p.vendorId === "16c0" ||
    (process.platform === "darwin" && p.vendorId === undefined && /^\/dev\/(tty|cu)\.usbmodem\d+$/.test(p.path))));
  if (!selected) throw new Error("Expected controller is absent");
  const callout = selected.path.replace(/^\/dev\/tty\./, "/dev/cu.");
  const port = { ...selected, path: existsSync(callout) ? callout : selected.path };
  const device = new Device(port.path);
  try {
    const firmware = await device.verifyVersion();
    if ((await device.get(Protocol.System.Enable)).valueOf()) throw new Error("Controller in use");
    const bias = Number(await device.get(Protocol.Config.Bias));
    const lpf = Number(await device.get(Protocol.Config.LPF));
    if (lpf !== BASELINE_LPF_HZ) throw new Error("Rig must start with its 120 Hz mirror LPF");
    const log = String(await device.get(Protocol.Config.Log)) as LogLevel;
    return { port, firmware, bias, lpf, log };
  } finally {
    device.release();
  }
}

async function arm(camera: Camera) {
  return armVisitCamera({ camera, reconfigure: async fn => { await fn(); }, release: () => camera.release() }, 32);
}

type Evidence = { eye: Eye; counter: number; serial: string; atNs: bigint; receivedNs: bigint;
  systemNs: bigint; width: number; height: number; path: string; format: string; frame: Frame };

function collect(eye: Eye, camera: Camera, images: Evidence[]) {
  const stream = camera.stream;
  const it = stream[Symbol.asyncIterator]();
  const job = (async () => {
    let counter = 0;
    for (;;) {
      const { done, value: frame } = await it.next();
      if (done) break;
      if (++counter > 32) { frame.release(); break; }
      images.push({ eye, counter, serial: camera.serial, atNs: frame.deviceTimestamp,
        receivedNs: steadyNowNs(), systemNs: frame.systemTimestamp, width: frame.width, height: frame.height,
        path: eye + "-" + counter + ".png", format: frame.raw_format, frame });
    }
  })();
  let failure: unknown;
  void job.catch(e => { failure = e; });
  return { check() { if (failure) throw failure; }, async stop() {
    try {
      await it.return!();
      await job;
    } finally {
      stream.release();
    }
  } };
}

type Triple = Record<Eye | "C", Camera>;

async function syncClock(controller: Controller, cams: Record<Eye, Camera>) {
  const clock = await pingControllerOffset(() => controller.readTimestamp(), { n: 20 });
  if (clock.jitterNs > 1_000_000n || !eyes.every(e => (cams[e].clockCalibration?.jitterNs ?? 1_000_000n) < 1_000_000n))
    throw new Error("Clock uncertainty too high");
  controller.setClockOffsetNs(clock.offsetNs);
  return clock;
}

type MotionSample = PlannedVisit["motion"]["samples"][number];

function poseWords(sample: MotionSample, link: VisitTransport) {
  return [sample.left, sample.right].flatMap(p => channels(p, link.bias, link.dv));
}

function slope(samples: MotionSample[], aUs: number, bUs: number, link: VisitTransport) {
  function differential(tUs: number) {
    const upper = Math.max(1, samples.findIndex(s => s.tOffsetUs >= tUs));
    const a = samples[upper - 1], b = samples[upper];
    const f = (tUs - a.tOffsetUs) / (b.tOffsetUs - a.tOffsetUs);
    const right = poseWords(b, link);
    const words = poseWords(a, link).map((v, i) => v + f * (right[i] - v));
    return [0, 2, 4, 6].map(i => dac2volt(words[i] - words[i + 1]));
  }
  const a = differential(aUs);
  return differential(bUs).map((v, i) => 1000 * (v - a[i]) / (bUs - aUs));
}

function checkHandoffs(plans: PlannedVisit[], events: VisitEvent[], link: VisitTransport,
                       proof: ReturnType<typeof compileRigProof>, toleranceUs: number) {
  const joins = [];
  for (let i = 1; i < plans.length; i++) {
    const outgoing = plans[i - 1], incoming = plans[i];
    if (!incoming.schedule.directHandoff) {
      expect(incoming.schedule.startUs).toBeGreaterThanOrEqual(outgoing.schedule.endUs);
      continue;
    }
    const splice = outgoing.motion.handoff!;
    const dueUs = outgoing.schedule.startUs + splice.tOffsetUs;
    expect(incoming.schedule.startUs).toBe(dueUs);
    expect(dueUs).toBeLessThan(outgoing.schedule.endUs);
    const index = outgoing.motion.samples.findIndex(s => s.tOffsetUs === splice.tOffsetUs);
    expect(index).toBeGreaterThan(0);
    const at = outgoing.motion.samples[index];
    const expectedPose = poseWords(at, link);
    expect(poseWords(incoming.motion.samples[0], link)).toEqual(expectedPose);
    const finished = events.find(e => e.visit === outgoing.visit && e.kind === "finished")!;
    const started = events.find(e => e.visit === incoming.visit && e.kind === "started")!;
    const previousExposure = events.find(e => e.visit === outgoing.visit && e.kind === "marker")!;
    // Both lifecycle events are published after the predecessor strobe drains.
    // The drive may already be a short distance into the successor trajectory.
    expect(finished.pose).toEqual(started.pose);
    expect(finished.atUs).toBeGreaterThanOrEqual(dueUs);
    expect(started.atUs - finished.atUs).toBeGreaterThanOrEqual(0);
    expect(started.atUs - dueUs).toBeLessThanOrEqual(toleranceUs);
    const allowedWords = Math.ceil(proof.rig.motion.maxSlewVoltsPerMs * (started.atUs - dueUs) * 65_535 / 400_000) + 1;
    expect(Math.max(...started.pose.map((v, axis) => Math.abs(v - expectedPose[axis])))).toBeLessThanOrEqual(allowedWords);
    for (const edge of Object.values(previousExposure.edges)) expect(edge.fallUs).toBeLessThanOrEqual(finished.atUs);

    // Compare the two sides of the encoded command at 0.5 ms resolution.
    // This spans multiple DAC steps on moving axes and bounds quantization error.
    const apertureUs = Math.min(500, splice.tOffsetUs, incoming.motion.samples.at(-1)!.tOffsetUs);
    const before = slope(outgoing.motion.samples, splice.tOffsetUs - apertureUs, splice.tOffsetUs, link);
    const after = slope(incoming.motion.samples, 0, apertureUs, link);
    const analytic = ([["left", "L"], ["right", "R"]] as const).flatMap(([side, eye]) => {
      const p = at.angles[side], v = splice.velocity[side];
      const A2V = proof.rig.motion.A2V[eye];
      const h = 1e-6;
      const a = A2V({ x: p.x - h * v.x, y: p.y - h * v.y });
      const b = A2V({ x: p.x + h * v.x, y: p.y + h * v.y });
      return [(b.x - a.x) / (2000 * h), (b.y - a.y) / (2000 * h)];
    });
    const maxVelocityJump = Math.max(...after.map((v, axis) => Math.abs(v - before[axis])));
    const maxSlope = Math.max(...analytic.map(Math.abs));
    joins.push({ from: outgoing.target.program.kind, to: incoming.target.program.kind, fromVisit: outgoing.visit,
      toVisit: incoming.visit, atUs: dueUs, actualUs: started.atUs, omittedBrakeUs: outgoing.schedule.endUs - dueUs,
      before, after, analytic, maxVelocityJump, maxSlope });
  }
  console.log("Direct handoffs", joins);
  expect(new Set(joins.map(j => `${j.from}->${j.to}`))).toEqual(new Set(["object->ring", "ring->strip", "strip->object"]));
  expect(joins.some(j => j.maxSlope > 0.05)).toBe(true);
  // The 0.5 ms averages include the planned acceleration on either side.
  for (const join of joins) expect(join.maxVelocityJump).toBeLessThanOrEqual(0.15);
  return joins;
}

class RigSoakJournal extends VisitJournal {
  onReservation?: (queued: number, predecessor: number, run: number) => void;
  readonly plans = new Map<number, PlannedVisit>();

  override turn(turn: Parameters<VisitJournal["turn"]>[0]) {
    super.turn(turn);
    if (this.onReservation && turn.kind === "planned") this.plans.set(turn.visit, turn);
  }

  override event<T extends Parameters<VisitJournal["event"]>[0]>(event: T) {
    super.event(event);
    if (event.kind === "reserved" && "queued" in event && "predecessor" in event &&
        typeof event.queued === "number" && typeof event.predecessor === "number" && event.run !== undefined)
      this.onReservation?.(event.queued, event.predecessor, event.run);
  }
}

async function cancelQueuedHandoff(controller: Controller, proof: ReturnType<typeof compileRigProof>,
                                    journal: RigSoakJournal, rig: ReturnType<typeof compileRigProof>["rig"],
                                    toleranceUs: number) {
  const link = controller.visitTransport();
  const stop = new AbortController();
  const events: VisitEvent[] = [];
  const plans: PlannedVisit[] = [];
  let reservation: { active: number; queued: number; run: number } | undefined;
  function abortWhenMoving() {
    if (!reservation || !plans.some(p => p.visit === reservation!.active)) return;
    journal.event({ kind: "hardware-stop-after-queue", run: reservation.run, visit: reservation.queued });
    stop.abort();
  }
  const unsubscribe = link.subscribe(packet => events.push(decodeVisitEvent(packet)));
  try {
    journal.onReservation = (queued, predecessor, run) => {
      const next = journal.plans.get(queued);
      const active = journal.plans.get(predecessor);
      if (next && active && next.schedule.startUs < active.schedule.endUs) {
        reservation = { active: predecessor, queued, run };
        abortWhenMoving();
      }
    };
    await expect(runVisitPasses({ link, roster: proof.roster, predictor: new TargetPredictor(), journal,
      rig, passes: 2, toleranceUs, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(3_000)]),
      onStarted: turn => {
        plans.push(turn);
        abortWhenMoving();
      } }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(reservation).toBeDefined();
    const { active, queued } = reservation!;
    expect(events.some(e => e.kind === "cancelled" && e.visit === queued)).toBe(true);
    expect(events.some(e => e.kind === "started" && e.visit === queued)).toBe(false);
    expect(events.some(e => e.kind === "fault")).toBe(false);
    const released = await probeVisits(link);
    expect(released).toMatchObject({ closed: true, fault: 0, active: 0, queued: 0, staged: 0 });
    const predecessor = plans.find(p => p.visit === active)!;
    expect(released.pose).toEqual(poseWords(predecessor.motion.samples.at(-1)!, link));
    await ramp(controller, heldPose(released), origin, rig);
    await sleep(120);
    console.log("Cancelled queued visit and ramped from its predecessor's held pose", { queued, released, events });
  } finally {
    journal.onReservation = undefined;
    journal.plans.clear();
    unsubscribe();
  }
}

async function runRolling(
  controller: Controller, proof: ReturnType<typeof compileRigProof>, journal: RigSoakJournal,
  cams: Triple, dir: string, calibration: { kind: string },
) {
  const link = controller.visitTransport();
  const initial = await probeVisits(link);
  if (!initial.closed || initial.stopping) throw new Error("Controller visit engine in use");
  const clock = await syncClock(controller, cams);
  const toleranceUs = 500;
  const capture = mode === "rolling-record" ? await import("./helpers/visit-recording") : null;
  const recording = capture?.createRigRecording(cams, journal);
  const base = join(dir, "rolling");
  const passes = recording ? 5 : handoff ? 3 : 1;
  const mirrorTiming = handoff ? calibratedMirrorTiming(controller.serialNumber, (await controller.visitSettings()).lpf,
    cams.L.serial, cams.R.serial) : undefined;
  if (handoff) expect(mirrorTiming).toBeDefined();
  const rig = { ...proof.rig, ...mirrorTiming, preparationUs: ROLLING_LIMITS.preparationUs,
    objectSettleUs: handoff ? ROLLING_LIMITS.objectSettleUs : proof.rig.objectSettleUs };
  const images: Evidence[] = [];
  const readers: ReturnType<typeof collect>[] = [];
  const events: VisitEvent[] = [];
  const plans: PlannedVisit[] = [];
  let unsubscribe = () => {};
  try {
    if (recording) {
      journal.setRollingClock({ offsetNs: clock.offsetNs, toleranceUs, maxSkewUs: 100 });
      await recording.start(base);
    } else {
      for (const eye of eyes) readers.push(collect(eye, cams[eye], images));
    }
    journal.event(calibration);
    journal.event({ kind: "clock", clock });
    await sleep(200);
    for (const reader of readers) reader.check();
    if (images.length) throw new Error("Unexpected frames before rolling triggers");
    await controller.enable();
    await controller.actuate(origin);
    await sleep(40);
    try {
      if (handoff) {
        await cancelQueuedHandoff(controller, proof, journal, rig, toleranceUs);
        for (const { frame } of images.splice(0)) frame.release();
      }
      unsubscribe = link.subscribe(packet => events.push(decodeVisitEvent(packet)));
      const report = await runVisitPasses({
        link, roster: proof.roster, predictor: new TargetPredictor(), journal,
        rig, passes, toleranceUs,
        signal: AbortSignal.timeout(3_000), onStarted: turn => plans.push(turn),
      });
      console.log("rolling", report);
      expect(report).toMatchObject({ planned: 3 * passes, skipped: 0, received: 9 * passes });
      if (handoff) {
        const released = await probeVisits(link);
        const last = plans.at(-1)!;
        expect(released).toMatchObject({ closed: true, fault: 0, active: 0, queued: 0, staged: 0,
          finished: last.visit, pose: poseWords(last.motion.samples.at(-1)!, link) });
      }
    } finally {
      const released = await probeVisits(link);
      if (!released.closed) throw new Error("Visit engine failed to release");
      await ramp(controller, heldPose(released), origin, proof.rig);
      const originState = handoff ? await probeVisits(link) : null;
      await controller.disable();
      await sleep(120);
      expect(released.fault).toBe(0);
      if (originState) {
        expect(originState.pose).toEqual(Object.values(origin).flatMap(p => channels(p, link.bias, link.dv)));
      }
    }
    expect(plans.map(p => p.target.id)).toEqual(Array.from({length: passes}, () => ["A", "B", "C"]).flat());
    expect(events.map(e => e.kind)).toEqual(plans.flatMap(() => ["started", "marker", "finished"]));
    if (handoff) journal.event({ kind: "hardware-handoffs", joins: checkHandoffs(plans, events, link, proof, toleranceUs) });
    const previous: Partial<Record<Eye, PreviousExposure>> = {};
    const measured = events.filter(e => e.kind === "marker").flatMap((event, index) => {
      const { visit, schedule } = plans[index];
      const [marker] = schedule.markers;
      expect(event).toMatchObject({ status: 0, visit, marker: 0 });
      expect(Object.keys(event.edges).sort()).toEqual([...marker.cameras].sort());
      const lateUs = event.triggerUs - schedule.startUs - marker.tOffsetUs;
      const pulseUs = event.triggerEndUs - event.triggerUs;
      const overrunUs = pulseUs - marker.pulseUs;
      expect(lateUs >= 0 && lateUs <= toleranceUs && overrunUs >= 0 && overrunUs <= toleranceUs).toBe(true);
      if (handoff && marker.cameras.length === 2) {
        const { L, R } = event.edges;
        expect(Math.max(Math.abs(L!.riseUs - R!.riseUs), Math.abs(L!.fallUs - R!.fallUs))).toBeLessThanOrEqual(100);
      }
      return marker.cameras.map(eye => {
        const { riseUs, fallUs } = event.edges[eye]!;
        expect(riseUs >= event.triggerUs && riseUs < fallUs && riseUs - event.triggerUs < toleranceUs).toBe(true);
        const prior = previous[eye];
        if (handoff && prior) {
          expect(event.triggerUs).toBeGreaterThanOrEqual(earliestTrigger(prior, marker.pulseUs, rig.cameras[eye]) - toleranceUs);
        }
        previous[eye] = { triggerUs: event.triggerUs, endUs: fallUs };
        return { eye, cycle: Math.floor(index / 3), marker: index % 3, pulseUs, lateUs, overrunUs,
          atNs: mcuUsToHostNs(BigInt(event.triggerUs), clock.offsetNs), strobeUs: riseUs - event.triggerUs };
      });
    });
    console.log("timing", { maxLatenessUs: Math.max(...measured.map(e => e.lateUs)),
      maxOverrunUs: Math.max(...measured.map(e => e.overrunUs)), maxStrobeUs: Math.max(...measured.map(e => e.strobeUs)) });
    if (!recording) {
      const joined = joinRigFrames(measured, images, toleranceUs);
      console.log("residualUs", joined.map(frame => frame.association?.residualUs));
      expect(images).toHaveLength(4 * passes);
      expect(joined.every(f => f.association)).toBe(true);
      for (const [i, { frame, ...image }] of images.entries()) {
        frame.save(join(dir, image.path));
        journal.event({ kind: "image", ...image, ...joined[i], toleranceUs });
      }
    }
  } finally {
    unsubscribe();
    try {
      if (controller.enabled) await controller.disable();
    } finally {
      await recording?.stop();
      await Promise.all(readers.map(reader => reader.stop()));
      for (const { frame } of images) frame.release();
    }
  }
  if (capture) {
    const report = await capture.verifyRollingRecording(base);
    console.log("FCAP", report);
    expect(report).toMatchObject({ markers: passes * 3, matched: passes * 4, stereo: passes });
  }
}

async function run(
  controller: Controller, proof: ReturnType<typeof compileRigProof>, cycles: number, journal: VisitJournal,
  cams: Record<Eye, Camera>, dir: string,
) {
  const { spec, labels } = proof.tour;
  const result: Array<TrajectoryFrameOutcome & { eye: Eye }> = [];
  const images: Evidence[] = [];
  const readers: ReturnType<typeof collect>[] = [];
  const clock = await syncClock(controller, cams);
  journal.event({ kind: "clock", clock });
  const tables = await Promise.all(staticTourLanes(spec).map(async lane => {
    const table = await controller.uploadTrajectory(lane.spec);
    table.onFrame(frame => {
      const row = { ...frame, eye: lane.eye,
        marker: frame.marker === null ? null : lane.originalMarkers[frame.marker] };
      result.push(row);
      journal.event({ kind: "trigger", ...row, hostNs: steadyNowNs() });
    });
    return table;
  }));
  let startNs = 0n;
  try {
    for (const eye of eyes) readers.push(collect(eye, cams[eye], images));
    await sleep(200);
    for (const reader of readers) reader.check();
    if (images.length) throw new Error("Unexpected camera frames before first trigger");
    await controller.enable();
    await ramp(controller, origin, spec.samples[0], proof.rig);
    await sleep(40);
    startNs = steadyNowNs() + 50_000_000n;
    for (const table of tables) journal.event({ kind: "start", trajectoryId: table.id, startNs, cycles });
    await Promise.all(tables.map(table => table.start(startNs, cycles)));
    const deadline = startNs + BigInt(cycles * spec.periodUs + 600_000) * 1000n;
    while (steadyNowNs() < deadline && result.filter(f => f.marker === null).length < 2) await sleep(5);
    if (result.filter(f => f.status === "ENDED").length !== 2) throw new Error("Missing finite end");
    await ramp(controller, spec.samples[0], origin, proof.rig);
    await sleep(120);
  } finally {
    try {
      await Promise.all(tables.map(table => table.dispose()));
    } finally {
      try { await controller.disable(); }
      finally { await Promise.all(readers.map(reader => reader.stop())); }
    }
  }
  const markers = result.filter(f => f.marker !== null);
  const expected = markers.flatMap(f => {
    const m = spec.markers![f.marker!];
    const dueNs = startNs + BigInt(f.cycle * spec.periodUs + m.tOffsetUs) * 1000n;
    return f.status !== "OK" ? [] : [f.eye].map(eye => ({
      eye, cycle: f.cycle, marker: f.marker!, target: labels[f.marker!].targetId,
      atNs: f.tTrigger, pulseUs: m.pulseUs, lateUs: Number(f.tTrigger - dueNs) / 1000,
      strobeUs: Number(f.tExposure - f.tTrigger) / 1000,
    }));
  });
  const toleranceUs = 500;
  const joins = joinRigFrames(expected, images, toleranceUs);
  for (const [i, { frame, ...image }] of images.entries()) {
    try {
      const path = join(dir, image.path);
      frame.save(path);
      const bytes = statSync(path).size;
      journal.event({ kind: "image", ...image, ...joins[i], bytes, toleranceUs });
    } finally { frame.release(); }
  }
  console.log("observations", { markers: markers.map(f => f.status), imageCount: images.length,
    lateUs: expected.map(e => e.lateUs), strobeUs: expected.map(e => e.strobeUs),
    residualUs: joins.map(j => j.association?.residualUs) });
  expect(result.at(-1)).toMatchObject({ status: "ENDED", cycle: cycles });
  for (const lane of staticTourLanes(spec))
    expect(markers.filter(f => f.eye === lane.eye).map(f => [f.cycle, f.marker, f.status])).toEqual(
      Array.from({length: cycles}, (_, c) => lane.originalMarkers.map(i => [c, i, "OK"])).flat());
  expect(expected.every(e => e.lateUs >= -1 && e.lateUs < 500 && e.strobeUs >= 0 && e.strobeUs < 500)).toBe(true);
  expect(images.length).toBe(cycles * 4);
  expect(joins.every(j => j.association)).toBe(true);
}

it.skipIf(!serial || !mode)("validates an explicitly selected three-target rig", async () => {
  if (!["preflight", "single", "repeat", "width", "rolling", "rolling-record", "live", "handoff"].includes(mode!)) throw new Error("Invalid rig run mode");
  setHostClock(steadyNowNs);
  const initial = await probePort();
  if (handoff) console.log("Controller before handoff soak", { firmware: initial.firmware, serial,
    bias: initial.bias, lpf: initial.lpf, log: initial.log });
  const cameras = await Camera.list();
  const snapshots = new Map<Camera, ReturnType<typeof snapshotVisitCamera>>();
  const dir = mkdtempSync(join(tmpdir(), "multi-tour-"));
  console.log("Private tour folder", dir);
  const journal = new RigSoakJournal({ source: rolling ? "rolling" : "rig",
    metadata: { initial, mode, strobe: "per-eye" } });
  if (mode !== "rolling-record" && mode !== "live") journal.start(join(dir, "visits.jsonl"));
  let success = false;
  try {
    const cams = {} as Record<Eye | "C", Camera>;
    for (const camera of cameras) {
      const { role } = await read<{ role?: Eye | "C" }>(["cameras", getCameraKey(camera)], {});
      if (!role) continue;
      if (cams[role]) throw new Error("Multiple cameras assigned to " + role);
      cams[role] = camera;
    }
    const { L, C, R } = cams;
    if (!L || !C || !R || ![L, C, R].every(c => c.model === "Blackfly S BFS-U3-16S2C"))
      throw new Error("Expected calibrated Blackfly triple");
    const key = await tripleConfigPath(L, C, R);
    if (!(await read(key, null))) throw new Error("Unknown camera triple");
    const converted = await loadConversions(L, C, R);
    if (!converted.CI.undistort) throw new Error("Missing center calibration");
    const { A2V } = useCoordinateConversions(converted);
    const baseline = resolveBaseline(converted.config.baseline_mm);
    for (const eye of eyes) snapshots.set(cams[eye], snapshotVisitCamera(cams[eye]));
    if (mode === "rolling-record" || mode === "live") snapshots.set(C, snapshotVisitCamera(C));
    const left = await arm(L), right = await arm(R);
    const proof = compileRigProof(A2V, baseline, { L: left.budget, R: right.budget }, mode === "width" ? 8_000 : 2_000);
    for (const lane of staticTourLanes(proof.tour.spec)) validateTrajectorySpec(lane.spec);
    const { labels, spec } = proof.tour;
    const budget = { peakVolts: proof.peakVolts, peakSlew: proof.peakSlew, samples: spec.samples.length,
      periodUs: spec.periodUs, markers: spec.markers, targets: labels.map(l => l.targetId) };
    console.log("proof", budget, "limits", left.limits, right.limits);
    const calibration = { kind: "calibration", key, center: C.serial, left, right, limits: proof.limits, budget };
    if (!rolling) {
      journal.event(calibration);
      journal.roster(proof.roster.list());
      journal.tour(proof.tour);
    }
    if (mode !== "preflight") {
      const controller = new Controller(initial.port);
      try {
        await controller.ready;
        if (controller.trajectoryVoltageLimit < proof.peakVolts)
          throw new Error("Controller incompatible with calibrated tour");
        if (mode === "live") {
          for (const [cam, snap] of snapshots) {
            if (cam === C) continue;
            restoreVisitCamera(cam, snap);
            expect(snapshotVisitCamera(cam)).toEqual(snap);
          }
          const { runLiveHarness } = await import("./multi-visit-live-harness");
          const { serializedCalibration } = await import("@modules/multi-fovea/planner/metadata");
          await runLiveHarness(controller, cams, proof, journal, dir, serializedCalibration(converted));
          for (const [cam, snap] of snapshots) {
            const current = snapshotVisitCamera(cam);
            // Free-running preview updates automatic exposure and gain before and after each tour.
            if (snap.timing.exposure_auto === "Continuous") current.timing.exposure = snap.timing.exposure;
            if (snap.auto === "Continuous") current.gain = snap.gain;
            expect(current).toEqual(snap);
          }
        } else if (rolling) {
          await runRolling(controller, proof, journal, cams, dir, calibration);
        } else {
          await run(controller, proof, mode === "repeat" ? 5 : 1, journal, cams, dir);
        }
      } finally {
        try {
          if (controller.enabled) await controller.disable();
          await controller.setBias(dac2volt(initial.bias));
          await controller.setLPF(initial.lpf);
          await controller.setLogLevel(initial.log);
        } finally { controller.release(); }
      }
    }
    success = true;
  } catch (err) {
    journal.event({ kind: "error", detail: String(err) });
    throw err;
  } finally {
    const errors: unknown[] = [];
    for (const [cam, snap] of snapshots) {
      try {
        restoreVisitCamera(cam, snap);
        const current = snapshotVisitCamera(cam);
        expect(current).toEqual(snap);
        console.log("restored", cam.serial, current.timing.exposure_mode, current.timing.exposure,
          current.timing.exposure_auto, current.gain, current.auto);
      }
      catch (e) { errors.push(e); }
    }
    for (const cam of cameras) cam.release();
    if (handoff) {
      try {
        const restored = await probePort();
        expect(restored).toEqual(initial);
        console.log("Verified disabled controller and restored bias, LPF and log level", {
          bias: restored.bias, lpf: restored.lpf, log: restored.log,
        });
      } catch (e) { errors.push(e); }
    }
    await journal.stop(success && !errors.length ? "complete" : "failed", { restoration: errors.map(String) });
    if (errors.length) throw new AggregateError(errors, errors.map(String).join(", "));
  }
});
