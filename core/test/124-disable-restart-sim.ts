// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A 50 Hz scan and its exposures on the simulated rig, the drivers switched
// off soon after each start and the scan started again at once, so the
// controller's trigger IDs go back while the last run's are still in view.
// Every trigger it reports is told once: none is `Unrecorded`. And mirrors that
// are switched off away from rest are shown at 0/0, where the controller parks them.
// virtual
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import type { ScanProgram } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep, waitUntil } from "./support/sim.ts";

const DEG = Math.PI / 180, PERIOD_US = 20_000, PULSE_US = 7000, ROUNDS = 8;
const program: ScanProgram = {
  center: { angles: dirOf({ x: 745, y: 590 }) }, fastest: { periodUs: PERIOD_US },
  shape: { kind: "raster", rows: 1, rowUs: PERIOD_US - 8000, blankUs: 0, flybackUs: 8000, ampXRad: DEG, ampYRad: 0, axisRad: 90 * DEG },
};

const rig = await openRig("lifted");
const { m, device, sim } = rig;
try {
  await sim.ctl(`strobe L 30 ${PULSE_US - 20} 5`);
  for (let k = 0; k < ROUNDS; k++) {
    const anchorNs = steadyNowNs() + 30_000_000n;
    await m.prepareScan("L", program);
    const sweep = (await m.scan("L", program, { phaseAnchorNs: anchorNs })).left!.sweeps[0]!;
    m.expose({ cameras: ["L"], pulseUs: PULSE_US, atNs: anchorNs + BigInt(sweep.startUs + 500) * 1000n, everyUs: PERIOD_US, throughTransfers: true });
    await sleep(100);
    await device.disable();
    m.halt();
    await sleep(600);
    await device.enable({ profile: "lifted" });
  }
  const at = () => {
    const { left, right } = m.poseAt(steadyNowNs())!;
    return [left!, right!].map(({ d }) => Math.hypot(d.x, d.y));
  };
  const away = { angles: dirOf({ x: 900, y: 500 }) };
  m.follow("L", away);
  m.follow("R", away);
  await waitUntil(() => at().every((d) => d > 1000), 2000, "away from rest");
  await device.disable();
  await sleep(200);
  assert.deepEqual(at(), [0, 0], "off, and shown at the last command");
  m.halt();
  await sleep(600);
  await device.enable({ profile: "lifted" });
  await sleep(200);
  assert.deepEqual(at(), [0, 0]);
  m.follow("L", away);
  m.follow("R", away);
  await waitUntil(() => at().every((d) => d > 1000), 2000, "away again");
  await sleep(2500);
  const counts: Record<string, number> = {};
  for (const r of rig.exposures) counts[r.status] = (counts[r.status] ?? 0) + 1;
  console.log(`124-disable-restart-sim: ${JSON.stringify(counts)}`);
  assert.equal(m.probe().unrecorded, 0);
  assert.ok(counts.Ok! >= ROUNDS && counts.Disabled! >= ROUNDS, JSON.stringify(counts));
} finally {
  await rig.close();
}
console.log("124-disable-restart-sim: every trigger told once OK.");
