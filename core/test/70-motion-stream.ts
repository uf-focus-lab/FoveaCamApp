// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The motion stream thread against a fake controller that plays segments:
// buffer depth, one replacement per input change, Late retry, sender stalls
// below and above the depth, poseAt against the played path, exposure
// records from requests and visits, and the halt on close.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { MotionController, type SegmentsEntry } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("70-motion-stream: skipped (requires openpty)");
  process.exit(0);
}

const LATE = 6;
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

try {
  // ---- start from rest ----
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

  // ---- depth held while following a moving track ----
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

  // ---- one replacement per input change ----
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

  // ---- Late refusal retried with a later splice ----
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

  // ---- poseAt matches the played path ----
  {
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

  // ---- sender stalls ----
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

    // Fast enough that every segment ends with a nonzero quantized tangent:
    // the controller only faults an underrun that ends in motion.
    update = motion.setTrack(1, { direction: { x: 0, y: 0 }, velocity: { x: 20, y: -10 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
    await sleep(200);
    const moving = await fake.query();
    const faultsBefore = faults.length;
    const restarts = motion.probe().restarts;
    motion.__stall(150);
    await sleep(800);
    const stalled = await fake.query();
    for (const lane of [0, 1]) {
      assert.equal(
        stalled.lanes[lane].underruns - moving.lanes[lane].underruns,
        1,
        `one underrun on lane ${lane}`,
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
  }

  // ---- exposure record from a request ----
  {
    motion.setCalibration(null, null, null, 1500, "cal-test");
    await sleep(200);
    const requestId = motion.expose({ cameras: ["L", "R"], pulseUs: 2000, afterSettleUs: 500 });
    await waitUntil(() => exposures.some((r) => r.requestId === requestId), 2000, "exposure record");
    const r = exposures.find((x) => x.requestId === requestId)!;
    assert.equal(r.status, "Ok");
    assert.equal(r.origin, "request");
    assert.deepEqual(r.cameras, ["L", "R"]);
    assert.equal(r.calibrationId, "cal-test");
    assert.equal(r.lagUs, 1500);
    assert(r.triggerNs !== null && r.releaseNs !== null);
    assert(Math.abs(Number(r.releaseNs! - r.triggerNs!) / 1e3 - 2000) < 300, "trigger to release in host time");
    for (const [lane, eye] of [[0, r.left!], [1, r.right!]] as const) {
      assert(eye && eye.riseNs !== null && eye.fallNs !== null);
      assert(eye.segments.length > 0);
      const first = eye.segments[0];
      const last = eye.segments[eye.segments.length - 1];
      assert(first.tUs <= eye.riseUs - 1500n, "segments start a mirror lag before opening");
      assert(last.tUs + BigInt(last.durationUs) >= eye.fallUs, "segments cover the closing");
      assert(eye.segments.some((s) => s.seq === eye.seqAtRise), "rise segment included");
      const [truth] = await fake.eval(lane, [Number(eye.riseUs)]);
      assert(Math.abs(eye.atRise.x - truth.x) <= 1 && Math.abs(eye.atRise.y - truth.y) <= 1);
      assert(eye.intended, "intended angles");
      assert(eye.trackUpdates.includes(update), `track update ${update} in ${eye.trackUpdates}`);
    }
  }

  // ---- exposures from visits ----
  {
    const from = exposures.length;
    motion.visits(
      [
        { id: 7, target: { volts: { x: 20, y: 0 } }, settleUs: 500, dwellUs: 2000 },
        { id: 8, target: { volts: { x: -20, y: 5 } }, settleUs: 500, dwellUs: 2000 },
      ],
      { repeat: true },
    );
    await sleep(800);
    const mine = exposures.slice(from).filter((r) => r.origin === "visit");
    assert(mine.length >= 6, `visits exposed: ${mine.length}`);
    assert(mine.every((r) => r.status === "Ok"), mine.map((r) => r.status).join());
    const ids = mine.map((r) => r.visitId);
    assert(ids.includes(7) && ids.includes(8));
    for (let i = 1; i < ids.length; i++) assert.notEqual(ids[i], ids[i - 1], "visits alternate");
    for (const r of mine) {
      const want = r.visitId === 7 ? 20 : -20;
      for (const eye of [r.left!, r.right!]) {
        assert(Math.abs(eye.intended!.volts.x - want) < 1e-6);
        assert(Math.abs(eye.atRise.x / 163.8375 - want) < 0.1, `at target during exposure: ${eye.atRise.x}`);
      }
    }
    report.push(`visits: ${mine.length} exposures in 800 ms`);
  }

  // ---- close halts and stops streaming ----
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
  const counted = faults.filter((f) => f.source === "planner" && f.kind !== "plan");
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted)}`);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`70-motion-stream: ${report.join("; ")}`);
console.log("70-motion-stream: depth, replacement, Late retry, stalls, poseAt, exposures and close OK.");
