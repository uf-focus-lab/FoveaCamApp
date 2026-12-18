// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the real firmware in the simulator (test/build/fovea-fw-sim, or
// FOVEA_FW_SIM): the visit timing of 78-motion-visits with strobed
// exposures. Skips when the simulator is not built.
// Run UNSANDBOXED: node core/test/79-motion-visits-sim.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { codeClock, perCameraPulse, readout, resumeAfterRefusal } from "./support/motion-visits.ts";
import { Sim, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`79-motion-visits-sim: skipped (fovea-fw-sim not built at ${binary})`);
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
  const m = motion;
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => faults.push(f));
  const strobe = async (left: number, right: number) => {
    await sim.ctl(`strobe L 30 ${left - 20} 5`);
    await sim.ctl(`strobe R 30 ${right - 20} 5`);
  };
  await strobe(2000, 2000);
  const env = { motion: m, exposures, faults, strobe };
  m.follow("both", { volts: { x: 0, y: 0 } });
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
  report.push(await codeClock(env));
  report.push(await perCameraPulse(env));
  const split = exposures.filter((r) => r.visitId === 3 && r.status === "Ok");
  for (const r of split) {
    const eye = r.left ?? r.right!;
    const width = Number(eye.fallUs - eye.riseUs);
    assert(Math.abs(width - (eye.pulseUs - 20)) <= 60, `strobe ${width} µs for a ${eye.pulseUs} µs pulse`);
  }
  report.push(await readout(env));
  report.push(await resumeAfterRefusal(env));
  const counted = faults.filter((f) => f.source === "planner" && f.kind !== "plan");
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted)}`);
} finally {
  motion?.close();
  device?.close();
  await sim.quit();
}
console.log(`79-motion-visits-sim: ${report.join("; ")}`);
console.log("79-motion-visits-sim: code clock, deadlines, per-camera pulse and readout, resumed tour OK.");
