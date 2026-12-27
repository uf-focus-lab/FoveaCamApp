// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Per-target native links out of the multi-target tracker, on the fake camera
// and the fake controller: `trackOut(id)` of N armed targets feeds N IMM
// bricks, each IMM's `motion_out` feeds a planner track, with no JS iterator on
// the tracker and no JS call per result. Checks: each IMM ingests only its own
// target's rows in batch order; an unarmed id delivers nothing; disarm stops a
// target's flow; the motion stream receives the samples over links only;
// teardown with the tracker released before its links, and links before the
// tracker, exits cleanly. The IMM speed gate holds a linked track through a
// teleport until the gap expires, then re-seeds at the new position.

import assert from "node:assert/strict";
import { Testing, Aravis, Tracker, steadyNowNs } from "core";
import { Device } from "core/Controller";
import { open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { stop, trackMany } from "./support/bricks.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("80-multi-track-links: skipped (requires openpty)");
  process.exit(0);
}

type Rect = { x: number; y: number; width: number; height: number };
const A = Aravis as any;

Testing.enableFakeCamera();
const camera = (await A.Camera.list())[0];
const probe0 = await camera.grab(2_000_000);
const [H, W] = probe0.raw.shape as [number, number];
probe0.release?.();

const roiAt = (fx: number, fy: number): Rect => ({ x: Math.floor(W * fx), y: Math.floor(H * fy), width: 64, height: 64 });
const ROIS: Record<string, Rect> = { a: roiAt(0.2, 0.2), b: roiAt(0.5, 0.35), c: roiAt(0.3, 0.55) };
const IDS = Object.keys(ROIS);
const report: string[] = [];

function wire(tracker: Tracker.MultiKcfTracker, ids: string[]) {
  return ids.map((id) => {
    const imm = Tracker.createImmPredictor({ name: `imm-80-${id}`, rateHz: 60 });
    const port = tracker.trackOut(id);
    const link = port.pipe(imm.measure_in);
    return { id, imm, port, link, measured: () => imm.probe().inputs.measure?.count ?? 0 };
  });
}

// ---- N targets reach N IMMs and the planner, no JS per result ----
{
  const fake = await MotionController.start();
  const device = new Device(fake.path);
  await device.verifyVersion();
  await device.enable();
  const motion = open(device);
  let callbacks = 0;
  motion.onExposure(() => callbacks++);
  motion.onFault(() => callbacks++);
  const tracker = trackMany(camera, "kcf-multi-80");
  try {
    const feeds = wire(tracker, IDS);
    const [ghost] = wire(tracker, ["ghost"]);
    for (const { id, imm } of feeds) {
      imm.setParams({ frame: { fx: W, fy: W, cx: W / 2, cy: H / 2 }, maxAgeMs: 1000 });
      tracker.arm(id, ROIS[id]);
    }
    const unlinks = feeds.map(({ imm }, k) => motion.linkTrack(10 + k, imm));
    // No lane follows them: the fake camera stamps no host time, and a track that
    // moves is extrapolated from its stamp to now.
    assert.equal(motion.probe().links, IDS.length);

    await waitUntil(() => feeds.every((f) => f.measured() > 5), 5000, "every IMM measured");
    const inputs = () => motion.probe().loop.inputs;
    const before = { call: inputs().input?.count ?? 0, link: inputs().link?.count ?? 0 };
    const measured = feeds.map((f) => f.measured());
    // Armed again in flow, each target goes on in its own rows.
    for (let k = 0; k < 10; k++) {
      for (const id of IDS) tracker.arm(id, ROIS[id]);
      await sleep(100);
    }
    const after = { call: inputs().input?.count ?? 0, link: inputs().link?.count ?? 0 };
    assert.equal(after.call, before.call, "no JS input into the motion stream");
    assert.equal(callbacks, 0, "no JS callback");
    assert(after.link - before.link >= IDS.length * 5, `planner samples over links: ${after.link - before.link}`);

    const frames = tracker.probe().outputs.track?.count ?? 0;
    for (const [k, f] of feeds.entries()) {
      const stats = f.link.probe();
      const n = f.measured() - measured[k];
      assert(n > 10, `${f.id} measured ${n}`);
      assert.equal(stats.written, stats.delivered + stats.dropped);
      assert(stats.delivered <= frames, `${f.id} at most one result per batch`);
      const last = f.imm.lastIngest();
      assert(last && last.seq > 0 && last.deviceTimestamp > 0n, `${f.id} last ingest ${JSON.stringify(last, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
    }
    assert.equal(ghost.link.probe().written, 0, "an unarmed id delivers nothing");
    assert.equal(ghost.measured(), 0);
    report.push(`${IDS.length} targets: ${feeds.map((f) => f.measured()).join("/")} measurements, ` +
      `${after.link - before.link} planner samples in 1 s, 0 JS calls`);

    tracker.disarm("a");
    await sleep(200);
    const stopped = feeds[0].link.probe().written;
    const others = feeds[1].link.probe().written;
    await sleep(300);
    assert.equal(feeds[0].link.probe().written, stopped, "a disarmed target delivers nothing");
    assert(feeds[1].link.probe().written > others, "the others keep flowing");

    // The node goes first: its links end with it.
    stop("kcf-multi-80");
    await waitUntil(() => !feeds[1].link.probe().open, 1000, "the links to end");
    for (const unlink of unlinks) unlink();
    assert.equal(motion.probe().links, 0);
    for (const f of [...feeds, ghost]) {
      f.link.release();
      f.port.release();
      f.imm.release();
    }
  } finally {
    motion.close();
    device.close();
    await fake.stop();
  }
}

// ---- the speed gate holds the track through a teleport ----
{
  const fake = await MotionController.start();
  const device = new Device(fake.path);
  await device.verifyVersion();
  await device.enable();
  const motion = open(device);
  const imm = Tracker.createImmPredictor({ name: "imm-80-gate", maxGapMs: 600 });
  try {
    imm.setParams({ frame: { fx: 1000, fy: 1000, cx: 500, cy: 400 }, maxAgeMs: 2000, maxSpeedRadS: 0.5 });
    motion.follow("both", { track: 20 });
    const unlink = motion.linkTrack(20, imm);
    const linked = () => motion.probe().loop.inputs.link?.count ?? 0;
    const voltsX = () => motion.poseAt(steadyNowNs())!.left!.volts.x;
    let seq = 0;
    const feed = async (x: number, ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        imm.ingest({ found: true, center: { x, y: 300 }, seq: seq++, deviceTimestamp: steadyNowNs() });
        await sleep(17);
      }
    };
    await feed(600, 400);
    const acceptedAt = Date.now();
    await sleep(100);
    assert(Math.abs(voltsX() - Math.atan(0.1)) < 0.01, `on the target: ${voltsX()}`);

    const samples = linked();
    await feed(800, 250);
    const rejected = imm.probe().speedRejects;
    assert(rejected >= 8, `teleport rejected ${rejected}`);
    assert.equal(linked(), samples, "no sample while rejecting");
    assert(Math.abs(voltsX() - Math.atan(0.1)) < 0.01, `held through the teleport: ${voltsX()}`);

    await feed(800, acceptedAt + 700 - Date.now());
    await sleep(150);
    assert(linked() > samples, "re-seeded after the gap");
    assert(Math.abs(voltsX() - Math.atan(0.3)) < 0.01, `on the new position: ${voltsX()}`);
    const settled = imm.probe().speedRejects;
    await feed(805, 200);
    assert.equal(imm.probe().speedRejects, settled, "a fresh acquisition tracks normally");
    report.push(`speed gate: ${rejected} rejected during a teleport, re-seeded after the 600 ms gap`);
    unlink();
  } finally {
    imm.release();
    motion.close();
    device.close();
    await fake.stop();
  }
}

// ---- links released before the tracker, under churn ----
for (let round = 0; round < 5; round++) {
  const tracker = trackMany(camera, `kcf-multi-80-${round}`);
  const feeds = wire(tracker, IDS);
  for (const id of IDS) tracker.arm(id, ROIS[id]);
  const iterator = tracker[Symbol.asyncIterator]();
  await iterator.next();
  await sleep(50 + round * 20);
  for (const f of feeds) {
    f.link.release();
    f.port.release();
    f.imm.release();
  }
  await iterator.return();
  stop(`kcf-multi-80-${round}`);
}
report.push("5 churn rounds clean");

console.log(`80-multi-track-links: ${report.join("; ")}`);
console.log("80-multi-track-links: per-target native links OK.");
