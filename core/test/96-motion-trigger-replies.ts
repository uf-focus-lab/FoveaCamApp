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
import assert from "node:assert/strict";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, type Visit, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("96-motion-trigger-replies: skipped (requires openpty)");
  process.exit(0);
}

const PULSE_US = 12300, READOUT_US = 8640, LISTS = 80;
const OVERLAP = 18, MALFORMED = 1;

const fake = await MotionController.start({ ackJitterUs: 12_000 });
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const m = open(device);
const records: ExposureRecord[] = [];
const faults: MotionFault[] = [];
m.onExposure((r) => records.push(r));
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
    m.visits(list, { repeat: true });
    await sleep(15 + ((k * 13) % 30));
  }
  m.visits([]);
  await sleep(300);
  const counts: Record<string, number> = {};
  for (const r of records) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const refused = (await fake.query()).log.triggers.filter((t) => t.status === OVERLAP || t.status === MALFORMED);
  summary = `${LISTS} lists, ${JSON.stringify(counts)}`;
  assert.equal(refused.length, 0, `trigger chunks refused: ${JSON.stringify(refused)} (${summary})`);
  assert.equal((counts.Overlap ?? 0) + (counts.Malformed ?? 0), 0, summary);
  assert.ok((counts.Ok ?? 0) > LISTS, summary);
  for (const eye of ["left", "right"] as const) {
    const fired = records
      .filter((r) => r.status === "Ok" && r[eye])
      .map((r) => ({ rise: Number(r[eye]!.riseUs), fall: Number(r[eye]!.fallUs) }))
      .sort((a, b) => a.rise - b.rise);
    for (let i = 1; i < fired.length; i++)
      assert.ok(fired[i].rise >= fired[i - 1].fall + READOUT_US - 100,
        `${eye} opens ${fired[i].rise - fired[i - 1].fall} µs after its previous close`);
  }
  const triggerFaults = faults.filter((f) => f.kind === "triggers" && f.value !== 6);
  assert.deepEqual(triggerFaults.map((f) => f.detail), []);
} finally {
  m.close();
  device.close();
  await fake.stop();
}
console.log(`96-motion-trigger-replies: ${summary}`);
console.log("96-motion-trigger-replies: chunks in flight keep the controller's queue in view, no Overlap OK.");
