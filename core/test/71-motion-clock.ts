// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The motion thread's controller clock model against a fake controller whose
// clock runs 50 ppm fast and whose replies are delayed by up to 1.5 ms of
// random jitter: the model's error stays under 100 µs, from ACK timestamps
// alone.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("71-motion-clock: skipped (requires openpty)");
  process.exit(0);
}

const SKEW_PPM = 50;
const fake = await MotionController.start({ skewPpm: SKEW_PPM, ackJitterUs: 1500 });
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const motion = open(device);
try {
  motion.setTrack(1, { direction: { x: -20, y: 0 }, velocity: { x: 3, y: 1 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
  motion.follow("both", { track: 1 });

  const errors: number[] = [];
  for (let second = 1; second <= 8; second++) {
    await sleep(1000);
    if (second < 4) continue;
    for (let k = 0; k < 10; k++) {
      const host = steadyNowNs();
      const pose = motion.poseAt(host)!;
      errors.push(pose.controllerUs - fake.controllerUs(host));
      await sleep(20);
    }
  }
  const worst = Math.max(...errors.map(Math.abs));
  const clock = motion.probe().clock;
  console.log(
    `71-motion-clock: worst error ${worst.toFixed(1)} µs over ${errors.length} samples; drift ${clock.driftPpm.toFixed(1)} ppm ` +
      `(true ${SKEW_PPM}), residual ${clock.residualUs.toFixed(1)} µs, fastest round trip ${clock.rttMinUs.toFixed(0)} µs`,
  );
  assert(worst < 100, `clock error ${worst.toFixed(1)} µs`);
  assert(Math.abs(clock.driftPpm - SKEW_PPM) < 20, `drift ${clock.driftPpm} ppm`);
  const q = await fake.query();
  assert.equal(q.lanes[0].underruns + q.lanes[1].underruns, 0);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log("71-motion-clock: drift and jitter tracked within 100 µs OK.");
