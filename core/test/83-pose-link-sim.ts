// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Homography undistort bricks linked to the pose of a fast scan played by the
// real firmware in the simulator (test/build/fovea-fw-sim, or FOVEA_FW_SIM):
// every frame warped by H of the modelled mirror pose at its own time,
// through a 200 ms event-loop stall; unlink, five link rounds and both
// teardown orders. Skips when the simulator is not built.
// Run UNSANDBOXED: node core/test/83-pose-link-sim.ts
// virtual
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Device } from "core/Controller";
import { open } from "core/Motion";
import { calibration, exposureMidpoints, poseAngles, poseLinkScenario } from "./support/pose-link.ts";
import { Sim, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`83-pose-link-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
let device: InstanceType<typeof Device> | null = null;
let motion: ReturnType<typeof open> | null = null;
const report: string[] = [];
try {
  device = new Device(await sim.pty());
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  await device.enable();
  motion = open(device);
  motion.setCalibration(calibration());
  await exposureMidpoints(motion, "sim", report);
  poseAngles(motion, "sim", report);
  motion.setCalibration(calibration());
  await poseLinkScenario(motion, "sim", report);
} finally {
  motion?.close();
  device?.close();
  await sim.quit();
}
for (const line of report) console.log(`83-pose-link-sim: ${line}`);
