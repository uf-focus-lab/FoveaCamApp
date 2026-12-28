// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the firmware simulator, on the baseline profile under the rig's
// mirror records and without them: a tour with exposures in it, follows,
// tracks that start, reverse and go stale, and ring scans whose amplitude
// or centre steps. A legal stream of programs and measurements plans
// without a fault and the controller never underruns, at the rig's centres
// and with tracks coasting toward the range limit.
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Device } from "core/Controller";
import { type MirrorRecord, type MotionFault, open } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./support/motion-controller-records.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`88-motion-baseline-records-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const D_PER_VOLT = 163.8375;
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
const EYES = ["L", "R"] as const;
type Eye = (typeof EYES)[number];
const RIG = { L: { x: 12.31, y: 13.9 }, R: { x: -17.68, y: 13.88 } };
const EDGE = { L: { x: 17.5, y: 13.9 }, R: { x: 17.5, y: 13.88 } };
const TRACK_V = 100;
const nowNs = () => process.hrtime.bigint();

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
  const granted = await device.enable({ profile: "baseline" });
  assert.equal(granted.profile, "baseline");
  await sim.ctl("strobe L 30 980 5");
  await sim.ctl("strobe R 30 980 5");
  const m = open(device);
  m.setProfile(granted.profile);
  let stage = "";
  const faults: (MotionFault & { stage: string })[] = [];
  m.onFault((f) => faults.push({ ...f, stage }));
  try {
    const runs = [
      { name: "records at the rig's centres", mirror: { records }, C: RIG },
      { name: "records, tracks coasting to the range", mirror: { records }, C: EDGE },
      { name: "no records, tracks coasting to the range", mirror: undefined, C: EDGE },
    ];
    for (const { name, mirror, C } of runs) {
      const from = faults.length;
      m.setCalibration({ eyeModels: ["identity", "identity"], limits: { rangeD: Math.floor(20 * D_PER_VOLT) }, ...(mirror ? { mirror } : {}), id: name });
      m.setReadout({ L: 10000, R: 10000 });
      const home = () => { for (const e of EYES) m.follow(e, { volts: C[e] }); };
      stage = `${name}: home`;
      home();
      await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
      await sleep(400);

      stage = `${name}: tour`;
      const hops = [[0, 0], [2, 0], [0, 2], [-2, 0], [0, -2]];
      let id = 0;
      await m.visits(
        hops.flatMap(([dx, dy]) => EYES.map((eye) => ({
          id: id++, eye, cameras: [eye], settleUs: 0, dwellUs: 2000,
          target: { volts: { x: C[eye].x + (eye === "R" && C === RIG ? -dx : -Math.abs(dx)), y: C[eye].y + dy } },
        }))),
        { repeat: true },
      );
      await sleep(1000);
      stage = `${name}: expose in the tour`;
      for (let k = 0; k < 10; k++) {
        m.expose({ cameras: [EYES[k % 2]], pulseUs: 1500, atNs: nowNs() + 30_000_000n });
        await sleep(40);
      }
      await sleep(300);
      stage = `${name}: follow`;
      home();
      await sleep(400);

      const tid: Record<Eye, number> = { L: 11, R: 12 };
      for (let rep = 0; rep < 4; rep++) {
        stage = `${name}: track hold`;
        const a0 = nowNs();
        for (const e of EYES) {
          m.setTrack(tid[e], { direction: { x: C[e].x - 1, y: C[e].y }, velocity: { x: 0, y: 0 }, atNs: a0, maxAgeUs: 500_000 });
          m.follow(e, { track: tid[e] });
        }
        await sleep(250);
        stage = `${name}: track go`;
        const s0 = nowNs();
        for (const e of EYES)
          m.setTrack(tid[e], { direction: { x: C[e].x - 1, y: C[e].y }, velocity: { x: TRACK_V, y: 0 }, atNs: s0, maxAgeUs: 60_000 });
        await sleep(15);
        stage = `${name}: track reverse`;
        const s1 = nowNs();
        const x = (e: Eye) => C[e].x - 1 + (TRACK_V * Number(s1 - s0)) / 1e9;
        // Every other reversal never comes: the track coasts on, stale.
        if (rep % 2 === 0)
          for (const e of EYES)
            m.setTrack(tid[e], { direction: { x: x(e), y: C[e].y }, velocity: { x: -TRACK_V, y: 0 }, atNs: s1, maxAgeUs: 60_000 });
        await sleep(120);
        stage = `${name}: track stop`;
        const p = m.poseAt(nowNs())!;
        for (const e of EYES) {
          const at = (e === "L" ? p.left : p.right).volts!;
          m.setTrack(tid[e], { direction: { x: at.x, y: C[e].y }, velocity: { x: 0, y: 0 }, atNs: nowNs(), maxAgeUs: 500_000 });
        }
        await sleep(150);
      }
      home();
      for (const e of EYES) m.dropTrack(tid[e]);
      await sleep(300);

      const ring = { kind: "ring", periodUs: 25_000, ampRad: 1, ratio: 1 } as const;
      const inward = (e: Eye, by: number) => ({ x: C[e].x - Math.sign(C[e].x) * by, y: C[e].y });
      for (let rep = 0; rep < 4; rep++) {
        stage = `${name}: ring`;
        const anchor = nowNs() + 20_000_000n;
        for (const e of EYES) await m.scan(e, { shape: ring, center: { volts: inward(e, 2) } }, { phaseAnchorNs: anchor });
        await sleep(250);
        stage = `${name}: ring step`;
        for (const e of EYES)
          await m.scan(e, rep % 2
            ? { shape: ring, center: { volts: inward(e, 1.5) } }
            : { shape: { ...ring, ampRad: 1.5 }, center: { volts: inward(e, 2) } }, { phaseAnchorNs: anchor });
        await sleep(150);
        stage = `${name}: home`;
        home();
        await sleep(200);
      }
      await m.visits([]);
      const own = faults.slice(from);
      assert.deepEqual(own.map((f) => `${f.source}/${f.kind}/${f.lane ?? "-"} @ ${f.stage}`), [], name);
      report.push(`${name}: no faults`);
    }
  } finally {
    m.close();
  }
  await device.disable();
} finally {
  device.close();
  await sim.quit();
}
console.log(`88-motion-baseline-records-sim: ${report.join("; ")}`);
console.log("88-motion-baseline-records-sim: legal streams plan without faults or underruns OK.");
