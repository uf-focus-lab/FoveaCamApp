// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the firmware simulator in the lifted profile (Bessel5 at 1000 Hz)
// with the rig's measured records (L 319.6/317.7 Hz, R 328.7/327.3 Hz, Q
// near 29): 1 V rings per eye from 20 to 250 Hz, alternating compensated
// and raw calibrations as a radius sweep does, keep more than the head
// horizon queued through every replacement and draw no fault.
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
  console.log(`85-motion-resonant-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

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
const calibrations = {
  comp: { eyeModels: ["identity", "identity"] as ["identity", "identity"], mirror: { records }, id: "resonant-comp" },
  raw: { eyeModels: ["identity", "identity"] as ["identity", "identity"], id: "resonant-raw" },
};
const RING_V = 1;
const CENTER_V = 10;
const HZ = [20, 100, 150, 200, 250];
// The head horizon: a replacement refilled in steps keeps more queued.
const MIN_DEPTH_US = 10_000;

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
  assert.deepEqual((await device.bind({ serials })).results, ["match", "match", "match"]);
  const granted = await device.enable({ profile: "lifted" });
  assert.equal(granted.profile, "lifted");

  for (const eye of ["L", "R"] as const) {
    const motion = open(device);
    const faults: MotionFault[] = [];
    motion.onFault((f) => faults.push(f));
    motion.setProfile(granted.profile);
    let mode: keyof typeof calibrations = "comp";
    motion.setCalibration(calibrations.comp);
    motion.follow(eye, { volts: { x: 0, y: CENTER_V } });
    await waitUntil(() => motion.probe().lanes[eye === "L" ? 0 : 1].state === "streaming", 2000, "streaming");
    await sleep(300);
    const steps: string[] = [];
    try {
      for (const hz of HZ)
        for (const m of ["comp", "raw"] as const) {
          if (m !== mode) {
            motion.setCalibration(calibrations[m]);
            mode = m;
            await sleep(300);
          }
          await motion.scan(eye, { shape: { kind: "ring", periodUs: Math.round(1e6 / hz), ampRad: RING_V }, center: { angles: { x: 0, y: CENTER_V } } });
          await sleep(500);
          const lane = motion.probe().lanes[eye === "L" ? 0 : 1];
          steps.push(`${m}${hz}:${(lane.minDepthUs! / 1e3).toFixed(0)}`);
          assert(lane.minDepthUs! > MIN_DEPTH_US, `${eye} ${m} ${hz} Hz: depth fell to ${lane.minDepthUs} µs behind the head`);
        }
      const bad = faults.filter((f) => f.kind !== "halt");
      assert.deepEqual(bad, [], `${eye}: ${steps.join(" ")} ${JSON.stringify(bad)}`);
      report.push(`${eye}: ${steps.length} rings, min depth ms ${steps.join(" ")}`);
    } finally {
      motion.close();
    }
  }
} finally {
  device.close();
  await sim.quit();
}
console.log(`85-motion-resonant-sim: ${report.join("; ")}`);
console.log("85-motion-resonant-sim: compensated and raw rings to 250 Hz on the rig's records, no underrun OK.");
