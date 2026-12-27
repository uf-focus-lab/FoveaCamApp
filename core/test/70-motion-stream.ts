// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The motion stream thread against a fake controller that plays segments:
// buffer depth, one replacement per input change, Late retry, sender stalls
// below and above the depth, poseAt against the played path (the command,
// and the mirror one lag behind it), exposure records from requests and
// visits, queued visit triggers truncated when the tour ends, one-off
// exposures during a scan without replanning, a refused request that leaves
// the previous motion running, a planner fault held and retried with
// backoff, poseAt through the controller's brakes, a disarm that stops
// streaming until enabled, and the halt on close. The plant is ideal
// throughout.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { MotionController, type SegmentsEntry } from "./support/motion-controller.ts";
import { HOST_BUSY, watchHost } from "./support/host-stall.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("70-motion-stream: skipped (requires openpty)");
  process.exit(0);
}

const LATE = 6;
const D_PER_VOLT = 65535 / 400;
/** A replacement goes out 3 ms ahead: a host 2 ms late already changes what the fake sees. */
const host = watchHost(2);
let part = "", from = 0, excused = 0;
/** Only what the host withheld within the failing section excuses it. */
const section = (name: string, excusedMs = 0) => { part = name; from = host.nowMs(); excused = excusedMs; };
const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const motion = open(device);
const exposures: ExposureRecord[] = [];
const faults: MotionFault[] = [];
motion.onExposure((r) => exposures.push(r));
motion.onFault((f) => faults.push(f));
const report: string[] = [];

const replacementsSince = (log: SegmentsEntry[], from: number, lane: number) =>
  log.slice(from).filter((s) => s.lane === lane && s.first < s.tailBefore);

/**
 * Exposures that are Ok, or Late or Short only because the fake controller's own loop
 * (a JS worker on a loaded host) fired a trigger that reached it at least
 * 1 ms before its open time.
 */
async function okOrFakeLate(records: ExposureRecord[]) {
  const { log } = await fake.query();
  for (const r of records.filter((x) => x.status !== "Ok")) {
    const fire = log.lateFires.find((f) => f.id === r.id);
    assert((r.status === "Late" || r.status === "Short") && fire && fire.queuedAt + 1000 <= fire.open, `exposure ${r.id} ${r.status}`);
  }
  return records.filter((r) => r.status === "Ok");
}

try {
  section("start from rest");
  motion.follow("both", { volts: { x: 10, y: -5 } });
  await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
  await sleep(300);
  {
    const pose = motion.poseAt(steadyNowNs())!;
    assert(pose, "clock known");
    for (const eye of [pose.left!, pose.right!]) {
      assert(Math.abs(eye.volts.x - 10) < 0.02 && Math.abs(eye.volts.y + 5) < 0.02, `settled at 10,-5 V: ${JSON.stringify(eye.volts)}`);
    }
    const q = await fake.query();
    assert(q.log.segments.every((s) => s.status === 0), "every SEGMENTS accepted");
  }

  section("depth held while following a moving track");
  const t0 = steadyNowNs();
  let update = motion.setTrack(1, { direction: { x: 0, y: 0 }, velocity: { x: 4, y: 2 }, atNs: t0, maxAgeUs: 60e6 });
  motion.follow("both", { track: 1 });
  await sleep(500);
  await fake.resetDepth();
  motion.probe();
  await sleep(1000);
  {
    const q = await fake.query();
    const probe = motion.probe();
    for (const lane of q.lanes) assert(lane.minDepthUs! > 35_000, `tracked depth held: ${lane.minDepthUs}`);
    assert.equal(q.lanes[0].underruns + q.lanes[1].underruns, 0);
    report.push(`depth min L ${(q.lanes[0].minDepthUs! / 1e3).toFixed(1)} ms R ${(q.lanes[1].minDepthUs! / 1e3).toFixed(1)} ms`);
    assert(probe.lanes.every((l) => l.minDepthUs! > 35_000), "probe sees the depth");
  }

  section("one replacement per input change");
  for (let k = 0; k < 5; k++) {
    const before = (await fake.query()).log.segments.length;
    update = motion.setTrack(1, {
      direction: { x: 0.5 * k, y: 0 },
      velocity: { x: 4 - k, y: 2 },
      atNs: steadyNowNs(),
      maxAgeUs: 60e6,
    });
    await sleep(80);
    const log = (await fake.query()).log.segments;
    for (const lane of [0, 1]) {
      const rep = replacementsSince(log, before, lane);
      assert.equal(rep.length, 1, `exactly one replacement on lane ${lane} for change ${k}`);
      assert.equal(rep[0].status, 0, "replacement accepted");
      const lead = rep[0].tStart - rep[0].atUs;
      assert(lead >= 200 && lead < 3000 + 4000 + 2000, `replacement lead ${lead} µs`);
    }
    assert(log.slice(before).every((s) => s.status === 0));
  }

  section("Late refusal retried with a later splice");
  {
    await fake.set({ spliceLeadUs: 8000 });
    const before = (await fake.query()).log.segments.length;
    const retries = motion.probe().lateRetries;
    update = motion.setTrack(1, { direction: { x: 1, y: 1 }, velocity: { x: 3, y: 1 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
    await sleep(150);
    const log = (await fake.query()).log.segments.slice(before);
    for (const lane of [0, 1]) {
      const ofLane = log.filter((s) => s.lane === lane && s.first < s.tailBefore);
      assert(ofLane.some((s) => s.status === LATE), `lane ${lane} saw Late`);
      assert.equal(ofLane[ofLane.length - 1].status, 0, `lane ${lane} retried and was accepted`);
    }
    assert(motion.probe().lateRetries > retries);
    await fake.set({ spliceLeadUs: 200 });
    const q = await fake.query();
    assert.equal(q.lanes[0].underruns + q.lanes[1].underruns, 0, "no underrun through the retry");
  }

  section("poseAt matches the played path");
  {
    assert.equal(motion.probe().profile, "baseline");
    let worst = 0;
    for (const offsetMs of [-20, -5, 0, 5, 20]) {
      const host = steadyNowNs() + BigInt(offsetMs * 1e6);
      const pose = motion.poseAt(host)!;
      for (const lane of [0, 1]) {
        const [truth] = await fake.eval(lane, [pose.controllerUs]);
        const eye = lane ? pose.right! : pose.left!;
        worst = Math.max(worst, Math.abs(eye.d.x - truth.x), Math.abs(eye.d.y - truth.y));
      }
    }
    assert(worst < 1.5, `poseAt within ${worst.toFixed(3)} d of the played path`);
    report.push(`poseAt worst ${worst.toFixed(3)} d`);
  }

  /** The pauses of `lane` since `us`, one that lasts still with them, ms. */
  const dryMs = async (lane: number, us: number) => {
    const played = await fake.played(lane, us), { nowUs } = await fake.query();
    return played.flatMap((x, i) => {
      const ms = ((played[i + 1]?.start ?? Math.max(nowUs, x.start + x.dur)) - x.start - x.dur) / 1e3;
      return ms > 0.01 ? [Math.round(ms)] : [];
    });
  };
  // Nothing here turns on a few milliseconds: only a longer delay of the host excuses it.
  const COUNTED_MS = 20;
  const withheld = () => report.push(`${part}: host withheld ${host.worst(from).toFixed(0)} ms`);

  section("a standing mirror that runs dry is no stop", COUNTED_MS);
  {
    // The scan is filled past the standing mirror, and no stall before this one has deepened either.
    const PERIOD_US = 200_000;
    await motion.scan("L", { shape: { kind: "ring", periodUs: PERIOD_US, ampRad: 0.2 } });
    motion.follow("R", { volts: { x: 10, y: -5 } });
    await sleep(1000);
    const before = await fake.query(), told = faults.length, { underruns, restarts } = motion.probe();
    motion.__stall(130);
    await sleep(600);
    const after = motion.probe();
    const dry = await Promise.all([0, 1].map((lane) => dryMs(lane, before.nowUs)));
    assert(dry[1].length > 0, "the standing mirror ran dry");
    assert.deepEqual(dry[0], [], "the scan never paused");
    assert.deepEqual(faults.slice(told).filter((f) => f.kind === "underrun"), [], "nothing to report");
    assert.deepEqual([after.underruns, after.restarts], [underruns, restarts], "nothing restarted");
    for (let us = 0; us < 500_000; us += 10_000) {
      const [now, lap] = await fake.eval(0, [before.nowUs + us, before.nowUs + us - PERIOD_US]);
      assert(Math.hypot(now.x - lap.x, now.y - lap.y) < 3, `the scan keeps its path ${us / 1e3} ms on: ${JSON.stringify([now, lap])}`);
    }
  }
  withheld();
  motion.follow("both", { track: 1 });
  await sleep(300);

  section("sender stalls");
  {
    await fake.resetDepth();
    const before = await fake.query();
    motion.__stall(25);
    await sleep(400);
    const after = await fake.query();
    for (const lane of [0, 1]) {
      assert.equal(after.lanes[lane].underruns, before.lanes[lane].underruns, "short stall keeps playing");
      assert(after.lanes[lane].minDepthUs! > 5_000, `depth under a 25 ms stall: ${after.lanes[lane].minDepthUs}`);
    }
    report.push(
      `25 ms stall: min depth L ${(after.lanes[0].minDepthUs! / 1e3).toFixed(1)} ms R ${(after.lanes[1].minDepthUs! / 1e3).toFixed(1)} ms`,
    );

    // The controller counts a queue that ends as run dry only if its last segment ends in motion. So fast,
    // even the shortest one, 250 µs, ends a unit from its control point: 13.2 per ms / 3 / 4 = 1.1.
    update = motion.setTrack(1, { direction: { x: 0, y: 0 }, velocity: { x: 80, y: -40 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
    await sleep(200);
    const moving = await fake.query();
    const faultsBefore = faults.length;
    const restarts = motion.probe().restarts;
    // Longer than the queues are ever filled, whatever delays they were filled for.
    motion.__stall(400);
    await sleep(1050);
    const stalled = await fake.query();
    const ends = await Promise.all([0, 1].map(async (lane) => {
      const played = await fake.played(lane, moving.nowUs);
      const last = played.find((x, i) => played[i + 1]?.start - x.start - x.dur > 20_000);
      return last && { durUs: last.dur, tangent: [last.p3x - last.p2x, last.p3y - last.p2y] };
    }));
    const seen = () => JSON.stringify({
      ends,
      lanes: [moving.lanes, stalled.lanes], faults: faults.slice(faultsBefore).map((f) => [f.kind, f.lane, f.detail]),
      segments: stalled.log.segments.slice(moving.log.segments.length).slice(0, 40).map((x) => [x.lane, x.status, ...[x.atUs, x.tStart].map((us) => Math.round((us - moving.nowUs) / 1e3))]),
    });
    for (const lane of [0, 1]) {
      assert.equal(
        stalled.lanes[lane].underruns - moving.lanes[lane].underruns,
        1,
        `one underrun on lane ${lane}: ${seen()}`,
      );
      assert.equal(stalled.lanes[lane].brakes - moving.lanes[lane].brakes, 1, `one brake on lane ${lane}`);
    }
    const underrunFaults = faults.slice(faultsBefore).filter((f) => f.kind === "underrun");
    assert.equal(underrunFaults.length, 2, "one underrun fault per lane");
    assert(motion.probe().restarts > restarts, "restarted");
    await fake.resetDepth();
    await sleep(500);
    const resumed = await fake.query();
    for (const lane of [0, 1]) {
      assert.equal(resumed.lanes[lane].underruns, stalled.lanes[lane].underruns, "clean restart");
      assert(resumed.lanes[lane].minDepthUs! > 35_000, `depth after restart ${resumed.lanes[lane].minDepthUs}`);
    }
    const tail = resumed.log.segments.slice(stalled.log.segments.length);
    assert(tail.length > 0 && tail.every((s) => s.status === 0), "streaming again");
    let worst = 0;
    for (const f of underrunFaults) {
      const lane = f.lane === "L" ? 0 : 1;
      for (let k = -2; k < 12; k++) {
        const pose = motion.poseAt(f.atNs + BigInt(k * 250_000))!;
        const [truth] = await fake.eval(lane, [pose.controllerUs]);
        const eye = lane ? pose.right! : pose.left!;
        worst = Math.max(worst, Math.abs(eye.d.x - truth.x), Math.abs(eye.d.y - truth.y));
      }
    }
    assert(worst < 1.5, `poseAt through the underrun brake within ${worst.toFixed(3)} d`);
  }

  section("a stop the controller does not report", COUNTED_MS);
  // The mirror should have moved by a DAC step, 6.1 mV, since its queue ended. 1e-3 V/s takes 6 s for that.
  for (const { speed, late = false } of [{ speed: 20 }, { speed: 1 }, { speed: 1, late: true }, { speed: 0.001 }]) {
    const at = `${speed} V/s${late ? ", told late by the controller too" : ""}`;
    motion.setTrack(1, { direction: { x: 0, y: 0 }, velocity: { x: speed, y: -speed / 2 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
    await sleep(500);
    const before = await fake.query();
    const faultsBefore = faults.length;
    const { restarts, underruns } = motion.probe();
    if (late) await fake.lateUnderruns();
    motion.__stall(400);
    await sleep(1050);
    const after = await fake.query();
    const reported = faults.slice(faultsBefore).filter((f) => f.kind === "underrun");
    const dry = await Promise.all([0, 1].map((lane) => dryMs(lane, before.nowUs)));
    assert(dry.every((ms) => ms.length > 0), `both ran dry at ${at}`);
    const crept = speed * (Math.max(...dry.flat()) / 1e3) * D_PER_VOLT;
    const lanes = crept < 1 ? [] : ["L", "R"];
    if (speed < 0.01) assert(crept < 1, `it creeps less than a step: ${crept.toFixed(2)} d`);
    report.push(`${at}: ${crept.toFixed(2)} d missed`);
    assert.deepEqual(reported.map((f) => f.lane).sort(), lanes, `underruns at ${at}: dry for ${JSON.stringify(dry)} ms`);
    const now = motion.probe();
    assert.equal(now.underruns - underruns, lanes.length, `counted once per lane at ${at}`);
    if (lanes.length) assert(now.restarts > restarts, `restarted at ${at}`);
    else assert.equal(now.restarts, restarts, `no restart at ${at}`);
    if (late) {
      assert.equal(now.restarts - restarts, 2, "restarted once per lane");
      const sent = after.log.faults.slice(before.log.faults.length).filter((f) => f.kind === 1);
      assert.deepEqual(sent.map((f) => f.lane).sort(), [0, 1], "the controller told of each as well");
    }
    for (const f of reported) {
      const lane = f.lane === "L" ? 0 : 1, pose = motion.poseAt(f.atNs + 5_000_000n)!;
      const [truth] = await fake.eval(lane, [pose.controllerUs]);
      const { d } = lane ? pose.right! : pose.left!;
      assert(Math.hypot(d.x - truth.x, d.y - truth.y) < 1.5, `poseAt through the stop at ${at}: ${JSON.stringify([d, truth])}`);
    }
  }
  withheld();

  section("an edit that waits for the clock leaves both mirrors fed", COUNTED_MS);
  {
    motion.follow("both", { volts: { x: 10, y: -5 } });
    await sleep(300);
    // Half of a reply this slow is more than a splice's lead; the clock's quicker replies age out.
    await fake.set({ ackDelayUs: 12_000 });
    await sleep(8000);
    const before = await fake.query(), told = faults.length;
    motion.follow("both", { volts: { x: 9, y: -5 } });
    await sleep(400);
    const waited = await fake.query();
    const dry = await Promise.all([0, 1].map((lane) => dryMs(lane, before.nowUs)));
    assert.equal(waited.lanes[0].hold.x, before.lanes[0].hold.x, "the edit waits");
    assert.deepEqual(dry, [[], []], "neither mirror's queue ran dry");
    assert.deepEqual(faults.slice(told).filter((f) => f.kind === "underrun"), []);
    await fake.set({ ackDelayUs: 0 });
    await waitUntil(() => Math.abs((motion.poseAt(steadyNowNs())?.left?.volts.x ?? 0) - 9) < 0.02, 2000, "the edit lands");
  }
  withheld();
  motion.follow("both", { track: 1 });
  update = motion.setTrack(1, { direction: { x: 0, y: 0 }, velocity: { x: 80, y: -40 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
  await sleep(300);

  section("exposure record from a request");
  {
    motion.setCalibration({ id: "cal-test" });
    await sleep(200);
    const lag = motion.probe().lanes[0].lagUs.x;
    let worst = 0;
    for (const offsetMs of [-20, -5, 0]) {
      const pose = motion.poseAt(steadyNowNs() + BigInt(offsetMs * 1e6))!;
      for (const lane of [0, 1]) {
        const [truth] = await fake.eval(lane, [pose.controllerUs - lag]);
        const mirror = (lane ? pose.right! : pose.left!).mirror!.d;
        worst = Math.max(worst, Math.abs(mirror.x - truth.x), Math.abs(mirror.y - truth.y));
      }
    }
    assert(worst < 1.5, `mirror pose within ${worst.toFixed(3)} d of the command one lag earlier`);
    const requestId = motion.expose({ cameras: ["L", "R"], pulseUs: 2000, afterSettleUs: 500 });
    await waitUntil(() => exposures.some((r) => r.requestId === requestId), 2000, "exposure record");
    const r = exposures.find((x) => x.requestId === requestId)!;
    assert.equal(r.status, "Ok");
    assert.equal(r.origin, "request");
    assert.deepEqual(r.cameras, ["L", "R"]);
    assert.equal(r.calibrationId, "cal-test");
    assert.equal(r.profile, "baseline");
    assert.equal(r.modelCheck, null);
    assert(r.triggerNs !== null && r.releaseNs !== null);
    assert(Math.abs(Number(r.releaseNs! - r.triggerNs!) / 1e3 - 2000) < 300, "trigger to release in host time");
    for (const [lane, eye] of [[0, r.left!], [1, r.right!]] as const) {
      assert(eye && eye.riseNs !== null && eye.fallNs !== null);
      assert(eye.segments.length > 0);
      const first = eye.segments[0];
      const last = eye.segments[eye.segments.length - 1];
      assert(first.tUs <= eye.riseUs - BigInt(Math.floor(lag)), "segments start a mirror lag before opening");
      assert(last.tUs + BigInt(last.durationUs) >= eye.fallUs, "segments cover the closing");
      assert(eye.segments.some((s) => s.seq === eye.seqAtRise), "rise segment included");
      assert(Math.abs(eye.lagUs.x - lag) < 1 && Math.abs(eye.lagUs.y - lag) < 1, `record lag ${eye.lagUs.x}`);
      assert(eye.mirror.length >= 10 && eye.mirror[0].tUs <= eye.riseUs && eye.mirror[eye.mirror.length - 1].tUs >= eye.fallUs, "mirror path over the window");
      const [lagged] = await fake.eval(lane, [Number(eye.mirror[2].tUs) - lag]);
      assert(Math.abs(eye.mirror[2].x - lagged.x) <= 1.5 && Math.abs(eye.mirror[2].y - lagged.y) <= 1.5, "mirror path one lag behind the command");
      const [truth] = await fake.eval(lane, [Number(eye.riseUs)]);
      assert(Math.abs(eye.atRise.x - truth.x) <= 1 && Math.abs(eye.atRise.y - truth.y) <= 1);
      assert(eye.intended, "intended angles");
      assert(eye.trackUpdates.includes(update), `track update ${update} in ${eye.trackUpdates}`);
    }
  }

  section("exposures from visits");
  {
    const from = exposures.length;
    await motion.visits(
      [
        { id: 7, target: { volts: { x: 20, y: 0 } }, settleUs: 500, dwellUs: 2000 },
        { id: 8, target: { volts: { x: -20, y: 5 } }, settleUs: 500, dwellUs: 2000 },
      ],
      { repeat: true },
    );
    await sleep(800);
    const mine = exposures.slice(from).filter((r) => r.origin === "visit");
    const ok = await okOrFakeLate(mine);
    assert(ok.length >= 6, `visits exposed: ${ok.length}`);
    const ids = mine.map((r) => r.visitId);
    assert(ids.includes(7) && ids.includes(8));
    for (let i = 1; i < ids.length; i++) assert.notEqual(ids[i], ids[i - 1], "visits alternate");
    for (const r of ok) {
      const want = r.visitId === 7 ? 20 : -20;
      for (const eye of [r.left!, r.right!]) {
        assert(Math.abs(eye.intended!.volts.x - want) < 1e-6);
        assert(Math.abs(eye.atRise.x / 163.8375 - want) < 0.1, `at target during exposure: ${eye.atRise.x}`);
      }
    }
    report.push(`visits: ${mine.length} exposures in 800 ms`);

    const before = await fake.query();
    motion.follow("both", { volts: { x: 0, y: 0 } });
    await sleep(300);
    const after = await fake.query();
    const truncations = after.log.triggers.slice(before.log.triggers.length).filter((t) => t.count === 0);
    assert(truncations.length > 0 && truncations.every((t) => t.status === 0), "queued visit triggers truncated");
    const leftover = exposures.slice(from).filter((r) => r.origin === "visit" && Number(r.plannedOpenUs) > before.nowUs + 20_000);
    assert.equal(leftover.length, 0, `visit exposures after the tour ended: ${leftover.length}`);
  }

  section("one-off exposures during a scan leave queued motion alone");
  {
    await motion.scan("both", { shape: { kind: "ring", periodUs: 50_000, ampRad: 0.2 } });
    await sleep(600);
    const quiet = motion.probe();
    await sleep(500);
    const scanning = motion.probe();
    const from = exposures.length;
    const ids: number[] = [];
    let at = steadyNowNs() + 50_000_000n;
    const end = steadyNowNs() + 500_000_000n;
    while (steadyNowNs() < end) {
      while (at < steadyNowNs() + 100_000_000n) {
        ids.push(motion.expose({ cameras: ["L", "R"], pulseUs: 2000, atNs: at }));
        at += 10_000_000n;
      }
      await sleep(10);
    }
    const exposing = motion.probe();
    await sleep(300);
    const mine = exposures.slice(from).filter((r) => ids.includes(r.requestId!));
    const ok = await okOrFakeLate(mine);
    assert(ok.length >= 40, `exposures during the scan: ${ok.length} Ok of ${mine.length}`);
    const packets = (a: typeof quiet, b: typeof quiet) => b.segmentPackets - a.segmentPackets;
    assert.equal(exposing.replans, scanning.replans, `replans during exposures: ${exposing.replans - scanning.replans}`);
    assert(packets(scanning, exposing) <= packets(quiet, scanning) * 1.5 + 4, `SEGMENTS packets ${packets(scanning, exposing)} vs ${packets(quiet, scanning)}`);
    report.push(`exposures during a scan: ${ok.length} Ok, ${packets(scanning, exposing)} SEGMENTS packets in 500 ms (${packets(quiet, scanning)} without)`);
  }

  section("a refused request leaves the previous motion running");
  {
    const from = faults.length;
    assert.throws(() => motion.follow("both", { volts: { x: 300, y: 0 } }), { code: "Range", lane: "L" });
    await sleep(300);
    assert.deepEqual(faults.slice(from), [], "refused before the planner");
    const probe = motion.probe();
    assert(probe.lanes.every((l) => l.state === "streaming"), `still streaming: ${probe.lanes.map((l) => l.state)}`);
    const radius = [0, 25, 50].map((ms) => {
      const pose = motion.poseAt(steadyNowNs() - BigInt(ms * 1e6))!;
      return Math.hypot(pose.left!.d.x, pose.left!.d.y);
    });
    assert(radius.every((r) => Math.abs(r - radius[0]) < 3 && r > 10), `ring goes on: ${radius}`);
  }

  section("a planner fault holds the lane, is reported and retried");
  {
    const from = faults.length;
    motion.setCalibration({ id: "cal-test", limits: { accelDPerMs2: 1 } });
    await sleep(1600);
    const planFaults = faults.slice(from).filter((f) => f.source === "planner" && f.kind === "plan");
    assert(planFaults.length >= 3, `retries reported: ${planFaults.length}`);
    assert(planFaults.every((f) => ["Accel", "Slew", "Range", "Accuracy"].includes(f.detail)), planFaults.map((f) => f.detail).join());
    const gaps = [];
    const leftFaults = planFaults.filter((f) => f.lane === "L");
    for (let i = 1; i < leftFaults.length; i++) gaps.push(Number(leftFaults[i].atNs - leftFaults[i - 1].atNs) / 1e6);
    for (let i = 1; i < gaps.length; i++) assert(gaps[i] > gaps[i - 1] * 1.5, `backoff grows: ${gaps.map((g) => g.toFixed(0))} ms`);
    const held = motion.probe();
    assert(held.lanes.every((l) => l.state === "faulted") && !held.streaming, `faulted, not streaming: ${held.lanes.map((l) => l.state)}`);
    const before = await fake.query();
    await sleep(150);
    const after = await fake.query();
    assert(after.log.segments.length - before.log.segments.length <= 4, "no hold segments while faulted");
    motion.setCalibration({ id: "cal-test" });
    await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 1000, "streaming after the fault");
    report.push(`planner fault: ${planFaults.length} reports, backoff ${gaps.map((g) => g.toFixed(0)).join("/")} ms`);
  }

  section("poseAt follows the controller's brake after HALT");
  {
    await sleep(300);
    const h0 = steadyNowNs();
    motion.halt();
    await sleep(100);
    const { log, lanes } = await fake.query();
    const haltUs = log.halts.at(-1)!;
    let worst = 0;
    for (let k = -4; k < 40; k++) {
      const pose = motion.poseAt(h0 + BigInt(k * 250_000))!;
      if (pose.controllerUs < haltUs - 2000) continue;
      for (const lane of [0, 1]) {
        const [truth] = await fake.eval(lane, [pose.controllerUs]);
        const eye = lane ? pose.right! : pose.left!;
        worst = Math.max(worst, Math.abs(eye.d.x - truth.x), Math.abs(eye.d.y - truth.y));
      }
    }
    const rest = motion.poseAt(steadyNowNs())!;
    for (const lane of [0, 1]) {
      const eye = lane ? rest.right! : rest.left!;
      assert.deepEqual({ x: eye.d.x + 0, y: eye.d.y + 0 }, { x: lanes[lane].hold.x + 0, y: lanes[lane].hold.y + 0 },
        `rest pose on lane ${lane}`);
    }
    assert(worst < 1.5, `poseAt through the brake within ${worst.toFixed(3)} d`);
    report.push(`brake after HALT: poseAt worst ${worst.toFixed(3)} d`);
  }

  section("a disarm stops streaming until enabled again");
  {
    await motion.scan("both", { shape: { kind: "ring", periodUs: 50_000, ampRad: 0.2 } });
    await waitUntil(() => motion.probe().streaming, 1000, "streaming");
    await fake.disarm();
    await waitUntil(() => motion.probe().lanes.every((l) => l.state === "disabled"), 500, "lanes disabled");
    assert.equal(motion.probe().streaming, false);
    const before = await fake.query();
    await sleep(300);
    const after = await fake.query();
    assert.equal(after.log.segments.length, before.log.segments.length, "nothing sent while disabled");
    assert.equal(motion.probe().streaming, false);
    await device.enable();
    await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 1000, "streaming after enable");
    motion.halt();
    await sleep(100);
  }

  section("close halts and stops streaming");
  {
    const before = await fake.query();
    motion.close();
    const closed = await fake.query();
    assert.equal(closed.log.halts.length, before.log.halts.length + 1, "close sent HALT");
    await sleep(100);
    const later = await fake.query();
    assert.equal(later.log.segments.length, closed.log.segments.length, "nothing streamed after close");
    for (const lane of later.lanes) assert(lane.queued === 0 && !lane.braking, "lanes at rest");
  }
  // The 400 ms stalls silence the planner on purpose.
  const counted = faults.filter((f) => (f.source === "planner" || f.kind === "refused") && !["plan", "disarm", "plannerSilent"].includes(f.kind));
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
} catch (error) {
  const withheld = host.worst(from);
  if (withheld <= excused) throw error;
  console.error(`${part}: the host withheld the processor for ${withheld.toFixed(0)} ms: ${error}`);
  process.exitCode = HOST_BUSY;
} finally {
  await host.close();
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`70-motion-stream: ${report.join("; ")}`);
console.log("70-motion-stream: depth, replacement, Late retry, stalls, poseAt, exposures and close OK.");
