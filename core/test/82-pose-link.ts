// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The native steering chain against the host chain on a grid, then a
// homography undistort brick per eye linked to the pose of a fake
// controller's fast scan: every frame warped by H of the modelled mirror
// pose at its own time, through a 200 ms event-loop stall, with no JS on the
// path; unlink, five link rounds and both teardown orders.
import assert from "node:assert/strict";
import { Device } from "core/Controller";
import { open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { calibration, exposureMidpoints, parityGrid, poseLinkScenario } from "./support/pose-link.ts";

if (process.platform === "win32") {
  console.log("82-pose-link: skipped (requires openpty)");
  process.exit(0);
}

const report: string[] = [];
const grid = parityGrid();
assert(grid.maxAbs < 1e-9, `native steering chain vs host: ${JSON.stringify(grid)}`);
report.push(`steering parity: ${grid.points} points, max |ΔH| ${grid.maxAbs.toExponential(2)}, max rel ${grid.maxRel.toExponential(2)}`);

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const motion = open(device);
try {
  motion.setCalibration(calibration({ lagUs: 1500 }));
  await exposureMidpoints(motion, "fake", report);
  await poseLinkScenario(motion, "fake", report);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
for (const line of report) console.log(`82-pose-link: ${line}`);
