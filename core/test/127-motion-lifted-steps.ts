// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Single steps in the lifted profile against the fake controller, which holds
// each segment to the profile's caps as the firmware does: from rest to 10 V
// and up to 140 V and back, then from one side to the other. Every one
// arrives and the controller refuses no segment. A write the controller does
// refuse is reported as the controller's, and the step arrives after it.

import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type MirrorRecord, type MotionFault, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("127-motion-lifted-steps: skipped (requires openpty)");
  process.exit(0);
}

const STEPS_V = [10, 25, 40, 80, 140];
const PATH_V = [...STEPS_V.flatMap((v) => [v, 0]), 140, -140, 140, 0];
const ARRIVED_V = 0.05;
const axis = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
const record: MirrorRecord = {
  x: axis,
  y: axis,
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 },
  voltageLimit: 150,
  slewVoltsPerMs: 8,
};

const fake = await MotionController.start({ grantLifted: true });
const device = new Device(fake.path);
await device.verifyVersion();
assert.equal((await device.enable({ profile: "lifted" })).profile, "lifted");
const motion = open(device);
const faults: MotionFault[] = [];
motion.onFault((f) => faults.push(f));
motion.setProfile("lifted");
motion.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records: [record, record] }, id: "lifted-steps" });
try {
  let from = 0;
  for (const to of PATH_V) {
    motion.follow("both", { volts: [{ x: to, y: 0 }, { x: to, y: 0 }] });
    const refused = () => faults.filter((f) => f.kind === "refused").map((f) => `${f.lane} ${f.detail}`);
    await waitUntil(() => {
      assert.deepEqual(refused(), [], `${from} V to ${to} V`);
      const pose = motion.poseAt(steadyNowNs());
      return [pose?.left, pose?.right].every((eye) => !!eye && Math.abs(eye.volts.x - to) < ARRIVED_V);
    }, 5000, `${from} V to ${to} V`);
    from = to;
  }
  await fake.refuseNext();
  motion.follow("both", { volts: [{ x: 10, y: 0 }, { x: 10, y: 0 }] });
  await waitUntil(() => {
    const pose = motion.poseAt(steadyNowNs());
    return [pose?.left, pose?.right].every((eye) => !!eye && Math.abs(eye.volts.x - 10) < ARRIVED_V);
  }, 5000, "10 V after a refusal");
  assert.deepEqual(faults.filter((f) => f.kind === "refused").map((f) => [f.source, f.detail]), [["controller", "Slew: check"]]);
} finally {
  motion.close();
  await device.disable();
  device.close();
  await fake.stop();
}
console.log(`127-motion-lifted-steps: ${PATH_V.length} steps up to 280 V arrived, none refused; a refusal is the controller's.`);
