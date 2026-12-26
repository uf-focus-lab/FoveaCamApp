// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The motion thread's controller clock model against a fake controller whose
// clock runs 50 ppm fast and whose replies are delayed by up to 1.5 ms of
// random jitter: the model's error stays under 100 µs, from ACK timestamps
// alone. Under replies of up to 40 ms nothing is planned before the pair is
// tight, so the first trigger is timed within the lead and the freeze.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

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

const LATE_US = 3000 + 1000;
for (let run = 0; run < 10; run++) {
  const slow = await MotionController.start({ skewPpm: SKEW_PPM, ackJitterUs: 40_000 });
  const link = new Device(slow.path);
  await link.verifyVersion();
  await link.enable();
  const stream = open(link);
  const seen: number[] = [], bounds: number[] = [], faults: string[] = [];
  stream.onFault((f) => faults.push(f.kind));
  try {
    stream.follow("both", { volts: { x: 0, y: 0 } });
    stream.expose({ cameras: ["L"], pulseUs: 2000, everyUs: 20_000 });
    await waitUntil(() => stream.probe().lanes.some((l) => l.state === "streaming"), 5000, "streaming");
    const host = steadyNowNs(), pose = stream.poseAt(host);
    bounds.push(stream.probe().clock.errorUs);
    if (pose) seen.push(Math.abs(pose.controllerUs - slow.controllerUs(host)));
    assert(bounds[0]! < LATE_US && seen.every((us) => us < LATE_US), `it started ${seen} µs off, bound ${bounds} µs`);
    assert(!faults.includes("triggers"), faults.join());
  } finally {
    stream.close();
    link.close();
    await slow.stop();
  }
}
// ---- replies too slow for good: named after 500 ms, for as long as it lasts ----
{
  const slow = await MotionController.start({ skewPpm: SKEW_PPM });
  const link = new Device(slow.path);
  await link.verifyVersion();
  await link.enable();
  await slow.set({ ackDelayUs: 40_000 });
  const stream = open(link);
  const kinds: string[] = [], ends: string[] = [];
  stream.onFault((f) => kinds.push(f.kind));
  stream.onExposure((r) => ends.push(r.status));
  try {
    stream.follow("both", { volts: { x: 0, y: 0 } });
    stream.expose({ cameras: ["L"], pulseUs: 2000 });
    stream.cancelExposure(stream.expose({ cameras: ["R"], pulseUs: 2000 }));
    await waitUntil(() => ends.length > 0, 400, "the cancelled one ends");
    await waitUntil(() => stream.probe().clock.settling, 5000, "clock settling");
    await waitUntil(() => ends.length > 1, 1000, "the waiting exposure ends");
    assert.deepEqual([kinds.filter((k) => k === "clockSettling").length, ends], [1, ["Cancelled", "Cancelled"]]);
    assert(stream.probe().lanes.every((l) => l.state !== "streaming"), "it moves before the pair is tight");
    await slow.set({ ackDelayUs: 0 });
    await waitUntil(() => stream.probe().lanes.every((l) => l.state === "streaming"), 5000, "streaming");
    assert(!stream.probe().clock.settling, "it still says so");
  } finally {
    stream.close();
    link.close();
    await slow.stop();
  }
}
console.log("71-motion-clock: drift and jitter tracked within 100 µs OK.");
