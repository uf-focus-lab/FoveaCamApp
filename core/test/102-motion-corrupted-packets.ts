// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the fake controller, which sends one packet with a bad CRC (rig
// run 33: "Bad rx data: corrupted packet" ×3 and "Discarded N replies that
// no request awaits" in one Multi Tracking session). Nothing is lost
// silently: a corrupted SEGMENTS or TRIGGERS reply is a lost reply,
// recovered with no resync, underrun or fault, every exposure slot keeping
// its record; a corrupted exposure record yields one "Unrecorded" record for
// its trigger. A corrupted frame cuts the patience of every motion request
// waiting: a TRIGGERS reply held behind it expires as lost, its chunk goes
// again, and the reply that does come is discarded as one no request
// awaits, every exposure still recorded.
import assert from "node:assert/strict";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { Prop } from "./support/wire.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("102-motion-corrupted-packets: skipped (requires openpty)");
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
const corruptions = async () => (await fake.query()).log.corrupted;

async function corrupted(arm: () => Promise<unknown>) {
  const before = (await corruptions()).length;
  await arm();
  for (let i = 0; i < 400 && (await corruptions()).length === before; i++) await sleep(5);
  const after = await corruptions();
  assert.equal(after.length, before + 1, "one packet was corrupted");
  return after.at(-1)!;
}

const lateFired = async () => new Set((await fake.query()).log.lateFires.map((f) => f.id));

// Every slot of the repeating exposure from `from` on has exactly one
// record, none off but `allowed` and those the fake controller's own loop
// fired late.
async function everySlot(label: string, request: number, from: number, allowed: (r: ExposureRecord) => boolean = () => false) {
  const late = await lateFired();
  const records = exposures.slice(from).filter((r) => r.requestId === request);
  assert(records.length > 20, `${label}: ${records.length} records`);
  const slots = records.map((r) => r.occurrence).sort((a, b) => a - b);
  const missing = slots.slice(1).flatMap((o, i) => (o - slots[i]! === 1 ? [] : [[slots[i], o]]));
  assert.equal(missing.length, 0, `${label}: slots without a record ${json(missing)}`);
  const off = records.filter((r) => r.status !== "Ok" && r.status !== "Short" && !allowed(r) && !(r.status === "Late" && late.has(r.id)));
  assert.equal(off.length, 0, `${label}: ${json(off.map((r) => [r.id, r.status, r.reason]))}`);
  return records;
}

/** No resync, underrun or fault across `body`; lanes streaming after. */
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
  await motion.scan("both", { shape: { kind: "ring", periodUs: 40_000, ampRad: 0.2 } });
  await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
  await sleep(500);
  const ring = motion.expose({ cameras: ["L", "R"], pulseUs: 2000, everyUs: 10_000 });
  await sleep(300);

  // ---- a corrupted SEGMENTS reply: a lost reply, the queue kept ----
  await quiet("segments", async () => {
    const { rxCorrupted, lostReplies } = device.stats;
    const from = exposures.length;
    await corrupted(() => fake.corruptReply(Prop.SEGMENTS));
    await sleep(400);
    assert.equal(device.stats.rxCorrupted, rxCorrupted + 1, "counted corrupted");
    assert(device.stats.lostReplies > lostReplies, "counted lost");
    const depth = motion.probe().lanes.map((l) => l.depthUs);
    assert(depth.every((d) => d > 100_000), `full depth again: ${json(depth)}`);
    const records = await everySlot("segments", ring, from);
    report.push(`corrupted SEGMENTS reply: lost, recovered, depth ${depth.map((d) => (d / 1e3).toFixed(0)).join("/")} ms, ${records.length} records`);
  });

  // ---- a corrupted TRIGGERS reply: the chunk counts as queued and goes again ----
  await quiet("triggers", async () => {
    const { rxCorrupted } = device.stats;
    const from = exposures.length;
    await corrupted(() => fake.corruptReply(Prop.TRIGGERS));
    await sleep(500);
    assert.equal(device.stats.rxCorrupted, rxCorrupted + 1, "counted corrupted");
    const records = await everySlot("triggers", ring, from);
    report.push(`corrupted TRIGGERS reply: ${records.length} records, every slot`);
  });

  // ---- a corrupted exposure record: its trigger is reported Unrecorded ----
  await quiet("record", async () => {
    const { rxCorrupted } = device.stats;
    const unrecorded = motion.probe().unrecorded;
    const from = exposures.length;
    const { id } = await corrupted(() => fake.corruptRecord());
    await waitUntil(() => exposures.slice(from).some((r) => r.status === "Unrecorded"), 3000, "Unrecorded record");
    await sleep(200);
    assert.equal(device.stats.rxCorrupted, rxCorrupted + 1, "counted corrupted");
    const lost = exposures.slice(from).filter((r) => r.status === "Unrecorded");
    assert.deepEqual(lost.map((r) => [r.id, r.requestId, r.reason]), [[id, ring, "no record from the controller"]]);
    assert.equal(motion.probe().unrecorded, unrecorded + 1, "probe counts it");
    const records = await everySlot("record", ring, from, (r) => r.status === "Unrecorded");
    report.push(`corrupted record: trigger ${id} reported Unrecorded, ${records.length} records, every slot`);
  });

  // ---- a corrupted frame while a TRIGGERS reply is late: the reply
  // expires as lost, the chunk goes again, the late reply is discarded ----
  await quiet("held", async () => {
    const { rxCorrupted, lostReplies, staleReplies } = device.stats;
    const from = exposures.length;
    // Within the 50 ms motion deadline, past the 10 ms a corrupted frame leaves.
    await fake.holdReply(Prop.TRIGGERS, 30_000);
    await corrupted(() => fake.corruptRecord(true));
    await sleep(1500);
    const q = await fake.query();
    assert.equal(q.log.heldReplies.length, 1, "a TRIGGERS reply was held");
    assert.equal(device.stats.rxCorrupted, rxCorrupted + 1, "counted corrupted");
    assert(device.stats.lostReplies > lostReplies, "the held reply expired as lost");
    assert(device.stats.staleReplies > staleReplies, "the late reply was discarded");
    const records = await everySlot("held", ring, from, (r) => r.status === "Unrecorded");
    assert.equal(records.filter((r) => r.status === "Unrecorded").length, 1, "the corrupted record is Unrecorded");
    report.push(`corrupted record behind a late TRIGGERS reply: ${device.stats.lostReplies - lostReplies} lost, ${device.stats.staleReplies - staleReplies} discarded, ${records.length} records, every slot`);
  });
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`102-motion-corrupted-packets: ${report.join("; ")}`);
console.log("102-motion-corrupted-packets: corrupted replies and records are lost, recovered and counted, never silently OK.");
