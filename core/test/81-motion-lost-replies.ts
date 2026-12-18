// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the fake controller, which executes a request and drops its reply:
// one lost reply of each kind mid-stream is a non-event. A lost SEGMENTS
// refill or head recovers within a few round trips with no resync and no
// underrun at full buffer depth, a lost TRIGGERS reply keeps every exposure,
// a lost HALT reply halts all the same, and a lost STATE reply is ignored.
import assert from "node:assert/strict";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { Prop } from "./support/wire.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("81-motion-lost-replies: skipped (requires openpty)");
  process.exit(0);
}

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
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? Number(x) : x));

const underruns = async () => (await fake.query()).lanes.reduce((n, l) => n + l.underruns, 0);
const dropsOf = async (prop: number) => (await fake.query()).log.droppedReplies.filter((d) => d.prop === prop).length;

/** Drops one reply of `prop` after `arm`, and returns the ms until it was dropped. */
async function drop(prop: number, arm: () => void = () => {}) {
  const before = await dropsOf(prop);
  await fake.dropReply(prop);
  arm();
  const t0 = performance.now();
  for (let i = 0; i < 400 && (await dropsOf(prop)) === before; i++) await sleep(5);
  assert.equal(await dropsOf(prop), before + 1, `a ${prop} reply was dropped`);
  return performance.now() - t0;
}

/** No resync, underrun or planner fault across `body`; lanes streaming after. */
async function quiet(label: string, body: () => Promise<void>) {
  const probe = motion.probe();
  const under = await underruns();
  const fault = faults.length;
  await body();
  await sleep(300);
  const after = motion.probe();
  assert.equal(after.restarts, probe.restarts, `${label}: no resync`);
  assert.equal(after.underruns, probe.underruns, `${label}: no underrun reported`);
  assert.equal(await underruns(), under, `${label}: no underrun on the controller`);
  assert(after.lanes.every((l) => l.state === "streaming"), `${label}: ${json(after.lanes.map((l) => l.state))}`);
  const raised = faults.slice(fault);
  assert.equal(raised.length, 0, `${label}: faults ${json(raised)}`);
}

try {
  motion.scan("both", { shape: { kind: "ring", periodUs: 40_000, ampRad: 0.2 } });
  await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
  await sleep(500);
  const ring = motion.expose({ cameras: ["L", "R"], pulseUs: 2000, everyUs: 10_000 });

  // ---- a lost refill: the controller queued it ----
  await quiet("refill", async () => {
    const ms = await drop(Prop.SEGMENTS);
    await sleep(200);
    const depth = motion.probe().lanes.map((l) => l.depthUs);
    assert(depth.every((d) => d > 100_000), `full depth again: ${json(depth)}`);
    report.push(`lost refill recovered (dropped after ${ms.toFixed(0)} ms), depth ${depth.map((d) => (d / 1e3).toFixed(0)).join("/")} ms`);
  });

  // ---- a lost head: the replacement the controller took is kept ----
  await quiet("head", async () => {
    await drop(Prop.SEGMENTS, () =>
      motion.scan("both", { shape: { kind: "ring", periodUs: 30_000, ampRad: 0.15 } }),
    );
    await sleep(300);
    assert(motion.probe().lanes.every((l) => l.program.kind === "scan" && l.program.timing?.periodUs === 30_000));
    report.push("lost head kept");
  });

  // ---- a lost TRIGGERS reply: every exposure still fires ----
  await quiet("triggers", async () => {
    const from = exposures.length;
    await drop(Prop.TRIGGERS);
    await sleep(400);
    const records = exposures.slice(from).filter((r) => r.requestId === ring);
    assert(records.length > 20, `${records.length} records`);
    assert(records.every((r) => r.status === "Ok"), json(records.filter((r) => r.status !== "Ok").map((r) => [r.status, Number(r.plannedOpenUs)])));
    const opens = records.map((r) => r.occurrence).sort((a, b) => a - b);
    const missing = opens.slice(1).filter((o, i) => o - opens[i]! !== 1);
    assert.equal(missing.length, 0, `slots skipped: ${json(missing)}`);
    report.push(`lost triggers: ${records.length} exposures, all Ok, no slot missed`);
  });

  // ---- a lost STATE reply is ignored ----
  await quiet("state", async () => {
    await drop(Prop.STATE);
    report.push("lost state ignored");
  });

  // ---- a lost HALT reply halts all the same ----
  motion.cancelExposure(ring);
  {
    const fault = faults.length;
    const halts = (await fake.query()).log.halts.length;
    await drop(Prop.HALT, () => motion.halt());
    let q = await fake.query();
    for (let i = 0; i < 200 && q.log.halts.length - halts < 2; i++) {
      await sleep(10);
      q = await fake.query();
    }
    await sleep(300);
    q = await fake.query();
    assert(q.log.halts.length - halts >= 2, `HALT sent again: ${q.log.halts.length - halts}`);
    assert(q.lanes.every((l) => !l.queued), "nothing queued after the halt");
    const raised = faults.slice(fault).filter((f) => f.kind === "halt");
    assert.equal(raised.length, 0, `halt faults ${json(raised)}`);
    report.push(`lost halt resent (${q.log.halts.length - halts} HALTs)`);
  }
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`81-motion-lost-replies: ${report.join("; ")}`);
console.log("81-motion-lost-replies: lost SEGMENTS, TRIGGERS, STATE and HALT replies are non-events OK.");
