// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the firmware simulator, under the rig's mirror records: a lifted
// tour paces its opens by the cameras' declared readout. With a 6 ms readout
// on camera and declared alike, every visit exposes on time, in visit order,
// at the target it names; a camera slower than declared drops every other
// trigger. Without records, a shaped visit reports the datasheet mirror's
// response to its command: a 55 Hz ring reaches |H(55 Hz)| of its amplitude.
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Device } from "core/Controller";
import { type ExposureRecord, type MirrorRecord, type MotionFault, open } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./support/motion-controller-records.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`87-motion-readout-tour-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const D_PER_VOLT = 163.8375;
const READOUT_US = 6000;
const PULSE_US = 1000;
const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = (hz: number, q: number) => ({
  resonanceHz: bounds(hz, 0.02),
  q: bounds(q, 0.25),
  gainRadPerVolt: bounds(1 / 1100, 0.1),
  delayUs: { value: 25, min: 0, max: 200 },
  tiltLimitRad: 0.2,
});
const recordOf = (x: [number, number], y: [number, number]): MirrorRecord => ({
  x: axis(...x),
  y: axis(...y),
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 },
  voltageLimit: 170,
  slewVoltsPerMs: 8,
});
const records: [MirrorRecord, MirrorRecord] = [recordOf([319.64, 29.65], [317.71, 27.85]), recordOf([328.67, 28.69], [327.34, 27.79])];
const targets = { triple: [{ x: -1, y: 0 }, { x: 1, y: 0.5 }, { x: 0, y: -1 }], pair: [{ x: -1, y: 0 }, { x: 1, y: 0 }] };

// The datasheet mirror behind the baseline driver filter, |H| at 55 Hz.
const NOMINAL_GAIN_55 = 0.8467;

const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
const device = new Device(await sim.pty());
const report: string[] = [];
try {
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  const serials: [number, number, number] = [201, 202, 203];
  const ids = { L: recordId("mirror-L"), R: recordId("mirror-R") };
  await commitRecord(device, mirrorRecordBytes(records[0], "L", serials[0], ids.L));
  await sleep(110);
  await commitRecord(device, mirrorRecordBytes(records[1], "R", serials[1], ids.R));
  await sleep(110);
  await commitRecord(device, bindingRecordBytes(serials, ids, recordId("binding")));
  await sleep(110);
  await device.bind({ serials });
  const granted = await device.enable({ profile: "lifted" });
  await sim.ctl("strobe L 30 980 5");
  await sim.ctl("strobe R 30 980 5");
  const m = open(device);
  m.setProfile(granted.profile);
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => faults.push(f));
  try {
    m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records }, id: "readout-records" });
    m.setReadout({ L: READOUT_US, R: READOUT_US });

    let peak = { x: 0, y: 0 };
    const tour = async (list: { x: number; y: number }[]) => {
      m.follow("both", { volts: list[0] });
      await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
      await sleep(300);
      const from = exposures.length;
      await m.visits(list.map((v, id) => ({ id, target: { volts: v }, dwellUs: 2000, cameras: ["L", "R"], pulseUs: PULSE_US })), { repeat: true });
      await sleep(1500);
      peak = m.probe().lanes[0].program.commandPeakVolts;
      m.follow("both", { volts: list[0] });
      await sleep(100);
      const records = exposures
        .slice(from)
        .filter((r) => r.origin === "visit")
        .sort((a, b) => Number(a.plannedOpenUs - b.plannedOpenUs));
      return records.slice(2, -2);
    };

    for (const [name, list] of Object.entries(targets)) {
      await sim.ctl(`readout L ${READOUT_US}`);
      await sim.ctl(`readout R ${READOUT_US}`);
      const records = await tour(list);
      const statuses = new Set(records.map((r) => r.status));
      assert.deepEqual([...statuses], ["Ok"], `${name}: statuses ${JSON.stringify(records.map((r) => r.status))}`);
      const gaps = records.slice(1).map((r, k) => Number(r.plannedOpenUs - records[k].plannedOpenUs)).sort((a, b) => a - b);
      const gap = gaps[gaps.length >> 1];
      assert(gap <= PULSE_US + READOUT_US + 500, `${name}: open to open ${gap} µs`);
      assert(records.length * gap > 1e6, `${name}: ${records.length} visits`);
      records.forEach((r, k) => {
        assert.equal(r.visitId, (records[0].visitId! + k) % list.length, `${name}: visit order at ${k}`);
        const target = list[r.visitId!];
        for (const eye of [r.left!, r.right!]) {
          const v = eye.intended!.volts;
          assert(Math.hypot(v.x - target.x, v.y - target.y) < 0.01, `${name}: visit ${r.visitId} intended ${JSON.stringify(v)}`);
          const inside = eye.mirror.filter((p) => p.tUs >= eye.riseUs && p.tUs <= eye.fallUs);
          for (const p of inside)
            assert(Math.hypot(p.x / D_PER_VOLT - target.x, p.y / D_PER_VOLT - target.y) < 0.02, `${name}: visit ${r.visitId} mirror off target`);
        }
      });
      const reach = Math.max(...list.map((v) => Math.abs(v.x)));
      assert(peak.x >= reach - 0.01, `${name}: command peak ${peak.x} V under the targets`);
      report.push(`${name} ${(1e6 / gap).toFixed(0)} opens/s, ${records.length} Ok, command peak ${peak.x.toFixed(2)} V`);
    }

    await sim.ctl(`readout L ${READOUT_US + 3000}`);
    await sim.ctl(`readout R ${READOUT_US + 3000}`);
    const slow = await tour(targets.triple);
    const timeouts = slow.filter((r) => r.status === "Timeout").length;
    assert(Math.abs(timeouts / slow.length - 0.5) < 0.1, `camera slower than declared: ${timeouts}/${slow.length} Timeout`);
    report.push(`camera 3 ms slower than declared: ${timeouts}/${slow.length} Timeout`);
    await sim.ctl(`readout L ${READOUT_US}`);
    await sim.ctl(`readout R ${READOUT_US}`);
  } finally {
    m.close();
  }
  await device.disable();
  for (let tries = 0; !(await device.enable({ profile: "baseline" }).then(() => true, () => false)); tries++) {
    assert(tries < 20, "enable baseline");
    await sleep(250);
  }
  const n = open(device);
  n.onExposure((r) => exposures.push(r));
  n.onFault((f) => faults.push(f));
  try {
    n.setCalibration({ eyeModels: ["identity", "identity"], id: "readout-identity" });
    const periodUs = Math.round(1e6 / 55);
    await sim.ctl(`strobe L 30 ${2 * periodUs - 20} 5`);
    n.follow("L", { volts: { x: 0, y: 0 } });
    await waitUntil(() => n.probe().lanes[0].state === "streaming", 3000, "streaming");
    await sleep(300);
    const from = exposures.length;
    await n.visits(
      [{ id: 9, eye: "L", cameras: ["L"], target: { volts: { x: 0, y: 0 } }, settleUs: 60_000, dwellUs: 2 * periodUs,
        shape: { kind: "ring", periodUs, ampRad: 1, ratio: 1, axisRad: 0 } }],
      { repeat: true },
    );
    await waitUntil(() => exposures.slice(from).filter((r) => r.status === "Ok").length >= 2, 4000, "ring");
    const eye = exposures.slice(from).filter((r) => r.status === "Ok").at(-1)!.left!;
    const inside = eye.mirror.filter((p) => p.tUs >= eye.riseUs && p.tUs <= eye.fallUs);
    const span = (k: "x" | "y") => (Math.max(...inside.map((p) => p[k])) - Math.min(...inside.map((p) => p[k]))) / D_PER_VOLT / 2;
    const bezier = (a: number, b: number, c: number, d: number, u: number) =>
      (1 - u) ** 3 * a + 3 * (1 - u) ** 2 * u * b + 3 * (1 - u) * u * u * c + u ** 3 * d;
    const played = eye.segments.flatMap((g) => Array.from({ length: 41 }, (_, i) => bezier(g.p0.x, g.p1.x, g.p2.x, g.p3.x, i / 40)));
    const commanded = (Math.max(...played) - Math.min(...played)) / D_PER_VOLT / 2;
    for (const k of ["x", "y"] as const)
      assert(Math.abs(span(k) / NOMINAL_GAIN_55 - 1) < 0.02, `55 Hz ring, reported mirror ${k} amplitude ${span(k)} V`);
    assert(Math.abs(commanded - 1) < 0.02, `55 Hz ring, commanded amplitude ${commanded} V`);
    report.push(`55 Hz ring: commanded ${commanded.toFixed(3)} V, mirror ${span("x").toFixed(3)} × ${span("y").toFixed(3)} V`);
    const peak = n.probe().lanes[0].program.commandPeakVolts;
    assert(Math.abs(Math.max(peak.x, peak.y) - 1) < 0.05, `uncompensated command peak ${JSON.stringify(peak)}`);
    report.push(`command peak ${peak.x.toFixed(3)} × ${peak.y.toFixed(3)} V`);

    const planner = faults.filter((f) => f.source === "planner" || f.kind === "refused");
    assert.deepEqual(planner, [], JSON.stringify(planner));
  } finally {
    n.close();
  }
} finally {
  device.close();
  await sim.quit();
}
console.log(`87-motion-readout-tour-sim: ${report.join("; ")}`);
console.log("87-motion-readout-tour-sim: readout-paced tours and the reported mirror OK.");
