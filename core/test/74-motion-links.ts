// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Native inputs, per-lane stops and repeating exposures against the fake
// controller: a synthetic brick feeds a track at 500 Hz with no JS in the
// loop and the lanes follow it; a setpoint brick drives follow; unlink and
// both teardown orders (brick first, stream first); the IMM brick's
// motion_out; halt of one lane while the other keeps its depth, and hold;
// a repeating exposure at 100 Hz for 5 s with exact count and spacing; a
// cancel mid-run truncating the controller queue; slots skipped while a lane
// is in a transfer.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { createImmPredictor } from "core/Tracker";
import { __testSetpointSource, __testTrackSource, type ExposureRecord, type MotionFault, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("74-motion-links: skipped (requires openpty)");
  process.exit(0);
}

const D_PER_VOLT = 163.8375;
const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
let motion = open(device);
const exposures: ExposureRecord[] = [];
const faults: MotionFault[] = [];
let callbacks = 0;
const listen = (m: typeof motion) => {
  m.onExposure((r) => {
    callbacks++;
    exposures.push(r);
  });
  m.onFault((f) => {
    callbacks++;
    faults.push(f);
  });
};
listen(motion);
const report: string[] = [];
const inputs = () => {
  const loop = motion.probe().loop;
  return { call: loop.inputs.input?.count ?? 0, link: loop.inputs.link?.count ?? 0 };
};
const voltsAt = (lane: 0 | 1, hostNs = steadyNowNs()) => {
  const pose = motion.poseAt(hostNs)!;
  return (lane ? pose.right! : pose.left!).volts;
};

/** Okay, or Late or Short only because the fake controller's JS loop fired late. */
async function okOrFakeLate(records: ExposureRecord[]) {
  const { log } = await fake.query();
  for (const r of records.filter((x) => x.status !== "Ok")) {
    const fire = log.lateFires.find((f) => f.id === r.id);
    assert((r.status === "Late" || r.status === "Short") && fire && fire.queuedAt + 1000 <= fire.open, `exposure ${r.id} ${r.status}`);
  }
  return records.filter((r) => r.status === "Ok");
}

try {
  // ---- a track from a native brick at 500 Hz, no JS in the loop ----
  {
    const source = __testTrackSource({ rateHz: 500, direction: { x: 2, y: -1 }, velocity: { x: 1, y: 0.5 }, maxAgeUs: 50_000 });
    motion.follow("both", { track: 1 });
    const unlink = motion.linkTrack(1, source);
    await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
    await sleep(300);
    const before = inputs();
    const emitted = source.emitted();
    const calls = callbacks;
    await fake.resetDepth();
    const t0 = Date.now();
    await sleep(2000);
    const seconds = (Date.now() - t0) / 1000;
    const after = inputs();
    const linked = after.link - before.link;
    const sent = source.emitted() - emitted;
    assert.equal(after.call, before.call, "no JS input during the run");
    assert.equal(callbacks, calls, `no JS callback during the run: ${JSON.stringify(faults.slice(-4), (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
    assert(sent / seconds > 450, `source rate ${(sent / seconds).toFixed(0)} Hz`);
    assert(linked >= sent * 0.95, `delivered ${linked} of ${sent}`);
    const probe = motion.probe();
    assert.equal(probe.links, 1);
    const q = await fake.query();
    // Each replacement head carries the splice lead plus the head horizon; the
    // rest of the depth follows it on the wire.
    for (const lane of q.lanes) assert(lane.minDepthUs! > 1_000, `depth under 500 Hz updates: ${lane.minDepthUs}`);
    assert.equal(q.lanes[0].underruns + q.lanes[1].underruns, 0);
    const now = steadyNowNs();
    let worst = 0;
    for (const lane of [0, 1] as const) {
      const a = voltsAt(lane, now - 500_000_000n);
      const b = voltsAt(lane, now);
      worst = Math.max(worst, Math.abs((b.x - a.x) / 0.5 - 1), Math.abs((b.y - a.y) / 0.5 - 0.5));
    }
    assert(worst < 0.05, `following the track at 1, 0.5 V/s within ${worst.toFixed(3)} V/s`);
    report.push(
      `linkTrack: ${(linked / seconds).toFixed(0)} updates/s delivered (${sent} emitted), 0 JS calls, ` +
        `min depth ${(Math.min(...q.lanes.map((l) => l.minDepthUs!)) / 1e3).toFixed(1)} ms, ` +
        `loop util ${(probe.loop.utilization * 100).toFixed(1)}%`,
    );

    unlink();
    unlink();
    await sleep(50);
    const stopped = inputs().link;
    await sleep(100);
    assert.equal(inputs().link, stopped, "nothing delivered after unlink");
    assert.equal(motion.probe().links, 0);
    source.release();
  }

  // ---- a setpoint from a native brick ----
  {
    const source = __testSetpointSource({ rateHz: 200, volts: [{ x: 5, y: 1 }, { x: -5, y: 1 }] });
    const unlink = motion.linkSetpoint("both", source);
    await sleep(400);
    for (const [lane, want] of [[0, 5], [1, -5]] as const) {
      const v = voltsAt(lane);
      assert(Math.abs(v.x - want) < 0.02 && Math.abs(v.y - 1) < 0.02, `setpoint on lane ${lane}: ${JSON.stringify(v)}`);
    }
    unlink();
    source.release();
    assert.throws(() => motion.linkTrack(2, __testSetpointSource({ rateHz: 10, volts: { x: 0, y: 0 } }).setpoint_out as never), /motion-track/);
  }

  // ---- brick closes first ----
  {
    const source = __testTrackSource({ rateHz: 500, direction: { x: 0, y: 0 } });
    const unlink = motion.linkTrack(3, source);
    await sleep(100);
    assert.equal(motion.probe().links, 1);
    source.end();
    await sleep(50);
    assert.equal(motion.probe().links, 0, "a brick that ended leaves no live link");
    const stopped = inputs().link;
    await sleep(50);
    assert.equal(inputs().link, stopped);
    unlink();
    source.release();
  }

  // ---- the IMM brick's motion_out ----
  {
    const imm = createImmPredictor({ name: "imm-74" });
    imm.setParams({ frame: { fx: 1000, fy: 1000, cx: 500, cy: 400 }, maxAgeMs: 1000 });
    const unlink = motion.linkTrack(4, imm);
    motion.follow("both", { track: 4 });
    const before = inputs();
    const t0 = steadyNowNs();
    for (let k = 0; k < 10; k++) {
      imm.ingest({ found: true, center: { x: 600, y: 300 }, seq: k, deviceTimestamp: t0 + BigInt(k * 16_666_667) });
      await sleep(17);
    }
    await sleep(200);
    assert.equal(inputs().link - before.link, 10, "one track sample per measurement");
    const v = voltsAt(0);
    assert(Math.abs(v.x - Math.atan(0.1)) < 0.01 && Math.abs(v.y - Math.atan(-0.1)) < 0.01, `IMM track ${JSON.stringify(v)}`);

    imm.setParams({ offset: { x: 0.05, y: -0.02 } });
    const t1 = steadyNowNs();
    for (let k = 10; k < 15; k++) {
      imm.ingest({ found: true, center: { x: 600, y: 300 }, seq: k, deviceTimestamp: t1 + BigInt((k - 10) * 16_666_667) });
      await sleep(17);
    }
    await sleep(200);
    const o = voltsAt(0);
    assert(Math.abs(o.x - Math.atan(0.1) - 0.05) < 0.01 && Math.abs(o.y - Math.atan(-0.1) + 0.02) < 0.01, `IMM track with offset ${JSON.stringify(o)}`);
    unlink();
    imm.release();
  }

  // ---- halt one lane, the other keeps streaming at depth; hold ----
  {
    const t0 = steadyNowNs();
    motion.setTrack(5, { direction: { x: 0, y: 0 }, velocity: { x: 2, y: 1 }, atNs: t0, maxAgeUs: 60e6 });
    motion.follow("both", { track: 5 });
    await sleep(400);
    const halts = (await fake.query()).log.halts.length;
    motion.halt("L");
    await sleep(200);
    await fake.resetDepth();
    await sleep(800);
    const q = await fake.query();
    assert.equal(q.log.halts.length, halts, "no protocol HALT for one lane");
    assert(q.lanes[1].minDepthUs! > 2_000, `R depth while L halted: ${q.lanes[1].minDepthUs}`);
    assert.equal(q.lanes[1].underruns, 0);
    const probe = motion.probe();
    assert.equal(probe.lanes[0].state, "idle");
    assert.equal(probe.lanes[1].state, "streaming");
    const l0 = voltsAt(0), l1 = voltsAt(0, steadyNowNs() - 100_000_000n);
    assert(Math.abs(l0.x - l1.x) < 1e-3 && Math.abs(l0.y - l1.y) < 1e-3, "L at rest");
    const r0 = voltsAt(1), r1 = voltsAt(1, steadyNowNs() - 100_000_000n);
    assert(Math.abs(r0.x - r1.x - 0.2) < 0.02, `R still moving: ${r0.x - r1.x}`);
    report.push(`halt L: R min depth ${(q.lanes[1].minDepthUs! / 1e3).toFixed(1)} ms, no HALT`);

    const held = voltsAt(1);
    motion.hold("R");
    await sleep(300);
    const h = voltsAt(1);
    assert(Math.abs(h.x - held.x) < 0.05 && Math.abs(h.y - held.y) < 0.05, `R held near ${JSON.stringify(held)}: ${JSON.stringify(h)}`);
    assert.equal(motion.probe().lanes[1].state, "streaming", "a held lane streams on");
    assert.equal((await fake.query()).log.halts.length, halts);
    motion.dropTrack(5);
  }

  // ---- a repeating exposure at 100 Hz for 5 s ----
  {
    motion.follow("both", { volts: { x: 3, y: 3 } });
    await sleep(300);
    const from = exposures.length;
    const before = inputs();
    const id = motion.expose({ cameras: ["L", "R"], pulseUs: 2000, rateHz: 100, count: 500 });
    await sleep(5000);
    await waitUntil(() => exposures.filter((r) => r.requestId === id).length >= 500, 1000, "500 exposures");
    await sleep(200);
    const mine = exposures.slice(from).filter((r) => r.requestId === id);
    assert.equal(mine.length, 500, `exactly 500 records: ${mine.length}`);
    assert.equal(inputs().call - before.call, 1, "one JS call for the whole run");
    const ok = await okOrFakeLate(mine);
    assert(ok.length >= 450, `Ok ${ok.length} of 500`);
    mine.sort((a, b) => a.occurrence - b.occurrence);
    mine.forEach((r, k) => assert.equal(r.occurrence, k, "slots 0..499"));
    for (let k = 1; k < mine.length; k++)
      assert.equal(Number(mine[k].plannedOpenUs - mine[k - 1].plannedOpenUs), 10_000, "exact spacing");
    let jitter = 0;
    for (let k = 1; k < ok.length; k++)
      if (ok[k].occurrence === ok[k - 1].occurrence + 1)
        jitter = Math.max(jitter, Math.abs(Number(ok[k].triggerUs - ok[k - 1].triggerUs) - 10_000));
    // The fake fires from a JS timer; firmware timing is asserted in 75.
    assert(jitter < 5000, `trigger spacing jitter ${jitter} µs`);
    for (const r of ok) for (const eye of [r.left!, r.right!]) assert(Math.abs(eye.atRise.x / D_PER_VOLT - 3) < 0.05);
    assert.equal(motion.probe().repeats, 0, "finished");
    report.push(`repeat 100 Hz x 500: ${ok.length} Ok, spacing exact, trigger jitter ${jitter} µs`);
  }

  // ---- cancel mid-run ----
  {
    const from = exposures.length;
    const id = motion.expose({ cameras: ["L"], pulseUs: 1000, rateHz: 200 });
    await sleep(1000);
    const before = await fake.query();
    motion.cancelExposure(id);
    await sleep(300);
    const after = await fake.query();
    const mine = exposures.slice(from).filter((r) => r.requestId === id);
    const truncations = after.log.triggers.slice(before.log.triggers.length).filter((t) => t.count === 0);
    assert(truncations.length > 0, "queued triggers truncated");
    // Triggers frozen on the controller when the truncation arrived still fire.
    const cancelledAt = truncations[0]!.atUs;
    const late = mine.filter((r) => Number(r.plannedOpenUs) > cancelledAt + 15_000);
    assert.equal(late.length, 0, `exposures after the cancel: ${late.length}`);
    assert(mine.length >= 150, `fired before cancel: ${mine.length}`);
    await sleep(200);
    assert.equal(exposures.slice(from).filter((r) => r.requestId === id).length, mine.length, "nothing after");
    assert.equal(motion.probe().repeats, 0);
    report.push(`cancel: ${mine.length} fired, truncated`);
  }

  // ---- slots skipped while a lane is in a transfer ----
  {
    motion.follow("L", { volts: { x: 20, y: 0 } });
    await sleep(200);
    const from = exposures.length;
    const id = motion.expose({ cameras: ["L"], pulseUs: 1000, everyUs: 4000, afterSettleUs: 500 });
    for (let k = 0; k < 10; k++) {
      motion.follow("L", { volts: { x: k % 2 ? 20 : -20, y: 0 } });
      await sleep(60);
    }
    motion.cancelExposure(id);
    await sleep(200);
    const mine = exposures.slice(from).filter((r) => r.requestId === id);
    const ok = await okOrFakeLate(mine);
    assert(ok.length > 10, `fired on path: ${ok.length}`);
    for (const r of ok) {
      const x = r.left!.atRise.x / D_PER_VOLT;
      assert(Math.abs(Math.abs(x) - 20) < 0.05, `on a target at rise: ${x}`);
    }
    const slots = new Set(mine.map((r) => r.occurrence));
    const last = Math.max(...slots);
    assert(slots.size < last, `skipped slots in transfers: ${last + 1 - slots.size}`);
    report.push(`on-path repeat: ${ok.length} fired, ${last + 1 - slots.size} slots skipped in transfers`);
  }

  // ---- stream closes first ----
  {
    const source = __testTrackSource({ rateHz: 500, direction: { x: 0, y: 0 } });
    const unlink = motion.linkTrack(6, source);
    await sleep(100);
    motion.close();
    await sleep(50);
    assert(source.emitted() > 0);
    unlink();
    source.release();
    motion = open(device);
    listen(motion);
    motion.follow("both", { volts: { x: 0, y: 0 } });
    await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "a new stream");
    const again = __testTrackSource({ rateHz: 500, direction: { x: 0, y: 0 } });
    motion.linkTrack(7, again);
    await sleep(100);
    motion.close();
    again.release();
  }

  const counted = faults.filter((f) => (f.source === "planner" || f.kind === "refused") && f.kind !== "plan");
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`74-motion-links: ${report.join("; ")}`);
console.log("74-motion-links: native links, per-lane halt and hold, repeating exposures OK.");
