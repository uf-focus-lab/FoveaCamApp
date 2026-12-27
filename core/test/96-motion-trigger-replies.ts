// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the fake controller, its replies late by up to 12 ms: a repeating
// tour of mono visits with the rig's 12.3 ms pulse and 8640 µs readout,
// restarted again and again by new lists. A trigger chunk still in flight
// when the triggers it replaces open keeps the planner's view of the
// controller's queue: no later chunk comes back Overlap or Malformed, and
// every exposure of one camera starts after the previous one's readout.
// Then a ring on L and a one-row line on R on a 20 ms code clock, sent again
// every quarter second: the line's window opens late in its row, so a ring
// window planned after it opens before it, and a restart between the two
// keeps the ring's window as well as the controller does. Last, a stereo
// object and a ring per eye, sent again each time just before the controller's
// loop stalls 15-30 ms: the replacement chunk arrives after its first trigger
// fired and is refused, and its triggers still ahead go with the next chunk
// (none fails Late more than 40 ms ahead unless the host was measurably held up), never inside one the controller
// fires or holds open.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, type Visit, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("96-motion-trigger-replies: skipped (requires openpty)");
  process.exit(0);
}

const PULSE_US = 12300, READOUT_US = 8640, LISTS = 80;
const CODE_US = 20_000, CODED_LISTS = 40, STALLED_LISTS = 80, MOST_STALLED = 480, LATE_AHEAD_US = 40_000;
const OVERLAP = 18, MALFORMED = 1, LATE = 6;

// An empty list between them: a list on its own would take over behind the
// planned visits, which withdraws no trigger.
const restart = async (list: Visit[]) => {
  await m.visits([]);
  await m.visits(list, { repeat: true });
};

const fake = await MotionController.start({ ackJitterUs: 12_000 });
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const m = open(device);
const records: ExposureRecord[] = [];
const faults: MotionFault[] = [];
// How far ahead of the controller's clock each trigger failed Late here opens, and the longest this
// process was kept from running shortly before.
const late: { aheadUs: number; hostDelayMs: number }[] = [];
const LATE_AFTER_NS = 200_000_000n, HOST_DELAY_MS = 20, BEAT_MS = 2, MOST_EXCUSED = 4;
let gaps: { at: bigint; ms: number }[] = [], beatAt = steadyNowNs();
const hostDelayMs = () => {
  const now = steadyNowNs();
  gaps = gaps.filter((g) => now - g.at < LATE_AFTER_NS);
  return Math.max(0, Number(now - beatAt) / 1e6 - BEAT_MS, ...gaps.map((g) => g.ms));
};
const beat = setInterval(() => {
  const now = steadyNowNs(), ms = Number(now - beatAt) / 1e6 - BEAT_MS;
  beatAt = now;
  if (ms > 1) gaps.push({ at: now, ms });
}, BEAT_MS);
m.onExposure((r) => {
  records.push(r);
  if (r.status === "Late" && !Number(r.triggerUs))
    late.push({ aheadUs: Number(r.plannedOpenUs) - fake.controllerUs(steadyNowNs()), hostDelayMs: hostDelayMs() });
});
m.onFault((f) => faults.push(f));
let summary = "";
try {
  m.setReadout({ L: READOUT_US, R: READOUT_US });
  m.follow("both", { volts: { x: 0, y: 0 } });
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
  const at = (x: number, y: number) => ({ volts: { x, y } });
  for (let k = 0; k < LISTS; k++) {
    const step = (k % 3) * 0.01;
    const list: Visit[] = [
      { id: 2 * k, eye: "L", cameras: ["L"], target: at(1 + step, 1), settleUs: 0, dwellUs: PULSE_US, pulseUs: PULSE_US },
      { id: 2 * k + 1, eye: "R", cameras: ["R"], target: at(-1, 1 + step), settleUs: 0, dwellUs: PULSE_US, pulseUs: PULSE_US },
    ];
    await restart(list);
    await sleep(15 + ((k * 13) % 30));
  }
  const origin = steadyNowNs();
  const clock = { phaseAnchorNs: origin, codePeriodUs: CODE_US, codeAnchorNs: origin, deadlineUs: CODE_US };
  for (let k = 0; k < CODED_LISTS; k++) {
    const tilt = (90 + 20 * (((k * 7) % 11) / 11 - 0.5)) * Math.PI / 180;
    const list: Visit[] = [
      { id: 1000 + 2 * k, eye: "L", target: at(1, 0), shape: { kind: "ring", periodUs: CODE_US, ampRad: 0.3 }, dwellUs: CODE_US, ...clock },
      { id: 1001 + 2 * k, eye: "R", target: at(-1, 0.1), shape: { kind: "raster", rows: 1, rowUs: CODE_US, blankUs: 0, flybackUs: 8000, ampXRad: 0.3, ampYRad: 0, axisRad: tilt }, fastest: true, dwellUs: CODE_US, ...clock },
    ];
    await restart(list);
    await sleep(250 + ((k * 13) % 30));
  }
  let seed = 5;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  // Whether a chunk comes too late is up to the stall: they go on until one did.
  const tooLate = async () => (await fake.query()).log.triggers.filter((t) => t.status === LATE).length;
  let stalled = 0;
  for (; stalled < STALLED_LISTS || (stalled < MOST_STALLED && !await tooLate()); stalled++) {
    const k = stalled;
    const list: Visit[] = [
      { id: 2000 + 3 * k, eye: "both", target: at(-1, 0.01 * (k % 3)), dwellUs: 2000, pulseUs: 2000 },
      { id: 2001 + 3 * k, eye: "L", target: at(0, 0), shape: { kind: "ring", periodUs: CODE_US, ampRad: 0.3 }, dwellUs: CODE_US, ...clock },
      { id: 2002 + 3 * k, eye: "R", target: at(1, 0), shape: { kind: "ring", periodUs: CODE_US, ampRad: 0.2 }, dwellUs: CODE_US, ...clock },
    ];
    await restart(list);
    await sleep(6 * random());
    await fake.stallLoop(15 + 15 * random());
    await sleep(200);
  }
  await m.visits([]);
  await sleep(300);
  const counts: Record<string, number> = {};
  for (const r of records) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const log = (await fake.query()).log;
  const refused = log.triggers.filter((t) => t.status === OVERLAP || t.status === MALFORMED);
  const firedRefused = log.triggers.filter((t) => t.status === LATE).length;
  const far = late.filter((l) => l.aheadUs > LATE_AHEAD_US);
  // Only a host that measurably stood still excuses one, and only a few: a planner that
  // holds this thread up would measure the same.
  const farLate = far.filter((l) => l.hostDelayMs < HOST_DELAY_MS).length;
  if (far.length)
    console.log(`Late over ${LATE_AHEAD_US / 1000} ms ahead: ${far.map((l) => `${(l.aheadUs / 1000).toFixed(1)} ms ahead, host held up ${l.hostDelayMs.toFixed(1)} ms`).join("; ")}`);
  summary = `${LISTS} + ${CODED_LISTS} + ${stalled} lists, ${JSON.stringify(counts)}, ${firedRefused} chunks refused as already fired, ${farLate} triggers failed Late over ${LATE_AHEAD_US / 1000} ms ahead with the host on time`;
  assert.equal(refused.length, 0, `trigger chunks refused: ${JSON.stringify(refused)} (${summary})`);
  assert.equal((counts.Overlap ?? 0) + (counts.Malformed ?? 0), 0, summary);
  assert.ok((counts.Ok ?? 0) > LISTS, summary);
  assert.ok(firedRefused > 0, summary);
  assert.equal(farLate, 0, summary);
  assert.ok(far.length <= MOST_EXCUSED, `${far.length} triggers failed Late far ahead (${summary})`);
  for (const eye of ["left", "right"] as const) {
    const fired = records
      .filter((r) => (r.status === "Ok" || r.status === "Short") && r[eye])
      .map((r) => ({ rise: Number(r[eye]!.riseUs), fall: Number(r[eye]!.fallUs) }))
      .sort((a, b) => a.rise - b.rise);
    for (let i = 1; i < fired.length; i++)
      assert.ok(fired[i].rise >= fired[i - 1].fall + READOUT_US - 100,
        `${eye} opens ${fired[i].rise - fired[i - 1].fall} µs after its previous close`);
  }
  const triggerFaults = faults.filter((f) => f.kind === "triggers" && f.value !== 6);
  assert.deepEqual(triggerFaults.map((f) => f.detail), []);
} finally {
  clearInterval(beat);
  m.close();
  device.close();
  await fake.stop();
}
console.log(`96-motion-trigger-replies: ${summary}`);
console.log("96-motion-trigger-replies: chunks in flight keep the controller's queue in view, no Overlap OK.");
