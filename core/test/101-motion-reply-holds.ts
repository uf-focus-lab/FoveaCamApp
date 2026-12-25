// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// timeout-s: 240
// Against the fake controller: a tour like the Multi Tracking app's untouched
// default roster (a stereo object and a ring on each eye on a 20 ms code
// clock) flies for a while, and every half second the reply to
// a SEGMENTS request, and every reply behind it, comes 20 to 80 ms late; past
// 50 ms the motion deadline expires it as lost, and the stream waits for a
// STATE to tell what it left queued; the stream thread stalls 30 ms with it.
// No top-up follows a head through such a wait: the reserve holds the waits
// and the stalls seen together, so the queues never run dry, keep a margin,
// and no lane restarts. A fractional readout rounds up to whole µs; a
// negative one is refused.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type MotionFault, type Visit, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";
import { Prop } from "./support/wire.ts";

if (process.platform === "win32") {
  console.log("101-motion-reply-holds: skipped (requires openpty)");
  process.exit(0);
}

const SECONDS = Number(process.env.SECONDS ?? 40), EVERY_MS = 500, CODE_US = 20_000;
const HOLD_MS = [20, 80] as const, STALL_MS = 30;
// What the fake controller's queues keep at their shallowest.
const MARGIN_US = 10_000;

const fake = await MotionController.start({ ackJitterUs: 2000 });
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const m = open(device);
const faults: MotionFault[] = [];
m.onFault((f) => faults.push(f));
let summary = "";
try {
  assert.throws(() => m.setReadout({ L: -1, R: 9000 }), /L must be between 0/);
  m.setReadout({ L: 8999.2, R: 9000 });
  m.follow("both", { volts: { x: 0, y: 0 } });
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
  const at = (x: number, y: number) => ({ volts: { x, y } });
  const origin = steadyNowNs();
  const clock = { phaseAnchorNs: origin, codePeriodUs: CODE_US, codeAnchorNs: origin, deadlineUs: CODE_US };
  const list: Visit[] = [
    { id: 1, eye: "both", target: at(-1, 0), dwellUs: 2000, pulseUs: 2000 },
    { id: 2, eye: "L", target: at(0, 0), shape: { kind: "ring", periodUs: CODE_US, ampRad: 0.3 }, dwellUs: CODE_US, ...clock },
    { id: 3, eye: "R", target: at(1, 0), shape: { kind: "ring", periodUs: CODE_US, ampRad: 0.2 }, dwellUs: CODE_US, ...clock },
  ];
  await m.visits(list, { repeat: true });
  await sleep(500);
  await fake.resetDepth();
  const p0 = m.probe();
  let seed = 3;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  let holds = 0, reserveMax = 0, replyMax = 0;
  for (const until = Date.now() + SECONDS * 1000; Date.now() < until; holds++) {
    await fake.holdReply(Prop.SEGMENTS, Math.round((HOLD_MS[0] + (HOLD_MS[1] - HOLD_MS[0]) * random()) * 1000));
    m.__stall(STALL_MS);
    await sleep(EVERY_MS);
    const { planning } = m.probe();
    reserveMax = Math.max(reserveMax, planning.reserveUs);
    replyMax = Math.max(replyMax, planning.replyUs);
  }
  const p1 = m.probe();
  const q = await fake.query();
  const shallowest = Math.min(...q.lanes.map((l) => l.minDepthUs ?? Infinity));
  const underruns = p1.underruns - p0.underruns, restarts = p1.restarts - p0.restarts;
  const kinds = [...new Set(faults.map((f) => `${f.kind}/${f.detail}`))];
  summary = `${holds} held replies, underruns ${underruns} restarts ${restarts}, shallowest ${(shallowest / 1e3).toFixed(1)} ms, reply ≤ ${(replyMax / 1e3).toFixed(0)} ms, reserve ≤ ${(reserveMax / 1e3).toFixed(0)} ms, lost ${device.stats.lostReplies}, faults ${JSON.stringify(kinds)}`;
  assert.equal(q.log.heldReplies.length, holds, summary);
  assert.equal(underruns, 0, summary);
  assert.equal(restarts, 0, summary);
  assert.equal(q.lanes.reduce((n, l) => n + l.underruns, 0), 0, summary);
  assert.ok(shallowest >= MARGIN_US, summary);
  assert.ok(replyMax >= HOLD_MS[1] * 1000 * 0.6, summary);
  await m.visits([]);
  await sleep(200);
} finally {
  m.close();
  device.close();
  await fake.stop();
}
console.log(`101-motion-reply-holds: ${summary}`);
console.log("101-motion-reply-holds: late SEGMENTS replies never run the queues dry OK.");
