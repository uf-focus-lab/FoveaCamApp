// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A single exposure names its time; a repeating one may leave it out.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { open, type ExposeRequest } from "core/Motion";
import { ScriptedController } from "./support/scripted-controller.ts";

if (process.platform === "win32") {
  console.log("131-expose-time: skipped (requires openpty)");
  process.exit(0);
}

const controller = new ScriptedController();
const device = new Device(controller.path);
try {
  await device.verifyVersion();
  await device.enable();
  const motion = open(device);
  const pulse = { cameras: ["L"], pulseUs: 100 } satisfies Partial<ExposeRequest>;
  const atNs = steadyNowNs() + 50_000_000n;
  const refused = (request: object, why: RegExp) =>
    assert.throws(() => motion.expose({ ...pulse, ...request } as unknown as ExposeRequest), why);
  refused({}, /a single exposure needs atNs/);
  refused({ atNs, afterSettleUs: 300 }, /apply to a repeating exposure/);
  assert(motion.expose({ ...pulse, atNs }) > 0);
  assert(motion.expose({ ...pulse, everyUs: 10_000, afterSettleUs: 300 }) > 0);
  motion.close();
  console.log("131-expose-time: OK");
} finally {
  device.close();
  controller.close();
}
process.exit(0);
