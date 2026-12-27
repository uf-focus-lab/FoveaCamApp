// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the fake controller: visit windows open on a code clock and a
// visit past its deadline is skipped and reported; a stereo visit pulses
// each camera for its own length; per-camera readout lets alternating mono
// visits overlap; a follow refused at its splice keeps the tour.
import assert from "node:assert/strict";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { waitUntil } from "./support/sim.ts";
import { codeClock, perCameraPulse, readout, resumeAfterRefusal } from "./support/motion-visits.ts";

if (process.platform === "win32") {
  console.log("78-motion-visits: skipped (requires openpty)");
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
const firedLate = async () => {
  const { log } = await fake.query();
  return (r: ExposureRecord) => log.lateFires.some((f) => f.id === r.id && f.queuedAt + 1000 <= f.open);
};
const env = { motion, exposures, faults, controllerUs: (ns: bigint) => fake.controllerUs(ns), firedLate };
const report: string[] = [];

try {
  motion.follow("both", { volts: { x: 0, y: 0 } });
  await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
  report.push(await codeClock(env));
  report.push(await perCameraPulse(env));
  report.push(await readout(env));
  report.push(await resumeAfterRefusal(env));
  const counted = faults.filter((f) => (f.source === "planner" || f.kind === "refused") && f.kind !== "plan");
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted)}`);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`78-motion-visits: ${report.join("; ")}`);
console.log("78-motion-visits: code clock, deadlines, per-camera pulse and readout, resumed tour OK.");
