// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the real firmware in the simulator (test/build/fovea-fw-sim, or
// FOVEA_FW_SIM): the visit timing of 78-motion-visits with strobed
// exposures, and cameras that ignore triggers while reading out: with no
// readout given, their misses are "Unpaced", not Timeout; with it, none
// miss. Skips when the simulator is not built.
// Run UNSANDBOXED: node core/test/79-motion-visits-sim.ts
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { codeClock, perCameraPulse, readout, resumeAfterRefusal } from "./support/motion-visits.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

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
  // Strobes as long as the longest pulse: a shorter one is judged Short.
  await strobe(3000, 3000);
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

  // ---- cameras still reading out ----
  {
    const READOUT_US = 6000;
    await sim.ctl(`readout L ${READOUT_US}`);
    await sim.ctl(`readout R ${READOUT_US}`);
    const tour = () =>
      m.visits(
        [
          { id: 21, target: { volts: { x: 2, y: 0 } }, cameras: ["L", "R"], settleUs: 300, dwellUs: 1000 },
          { id: 22, target: { volts: { x: 2, y: 0 } }, cameras: ["L", "R"], settleUs: 300, dwellUs: 1000 },
        ],
        { repeat: true },
      );
    const statuses = async () => {
      await sleep(300);
      const from = exposures.length;
      await sleep(600);
      const counts: Record<string, number> = {};
      for (const r of exposures.slice(from).filter((r) => r.origin === "visit")) counts[r.status] = (counts[r.status] ?? 0) + 1;
      return counts;
    };
    await strobe(1000, 1000);
    m.setReadout({});
    await tour();
    const unpaced = await statuses();
    assert(unpaced.Unpaced > 10 && !unpaced.Timeout, `no readout: ${JSON.stringify(unpaced)}`);
    assert(exposures.filter((r) => r.status === "Unpaced").every((r) => r.reason === "readout"));
    assert(m.probe().unpaced > 0);
    m.setReadout({ L: READOUT_US + 200, R: READOUT_US + 200 });
    await tour();
    const paced = await statuses();
    assert(paced.Ok > 10 && Object.keys(paced).length === 1, `readout ${READOUT_US + 200} µs: ${JSON.stringify(paced)}`);
    report.push(`cameras reading out ${READOUT_US} µs: ${JSON.stringify(unpaced)} without a readout, ${JSON.stringify(paced)} with it`);
    m.setReadout({});
    await sim.ctl("readout L 0");
    await sim.ctl("readout R 0");
  }
  const counted = faults.filter((f) => (f.source === "planner" || f.kind === "refused") && f.kind !== "plan");
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted)}`);
} finally {
  motion?.close();
  device?.close();
  await sim.quit();
}
console.log(`79-motion-visits-sim: ${report.join("; ")}`);
console.log("79-motion-visits-sim: code clock, deadlines, per-camera pulse and readout, resumed tour, unpaced cameras OK.");
