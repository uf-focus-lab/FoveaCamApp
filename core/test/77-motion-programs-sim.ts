// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the real firmware in the simulator (test/build/fovea-fw-sim, or
// FOVEA_FW_SIM): a refused visit list or follow leaves the running tour
// untouched, with no gap in its strobed exposures; strobed exposure events
// linked into a raster stack name each frame's batch through a phase-anchor
// change and a dropped frame. Skips when the simulator is not built.
// Run UNSANDBOXED: node core/test/77-motion-programs-sim.ts
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { BrickPipe, bands, frame } from "./support/motion-controller-bricks.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`77-motion-programs-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
let device: InstanceType<typeof Device> | null = null;
let motion: ReturnType<typeof open> | null = null;
const report: string[] = [];
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? Number(x) : x));
const strobe = async (pulseUs: number) => {
  for (const cam of ["L", "R"]) await sim.ctl(`strobe ${cam} 30 ${pulseUs - 20} 5`);
};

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
  m.follow("both", { volts: { x: 0, y: 0 } });
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");

  // ---- a refused edit leaves the running tour untouched ----
  {
    await strobe(2000);
    await m.visits(
      [
        { id: 7, target: { volts: { x: 20, y: 0 } }, settleUs: 500, dwellUs: 2000 },
        { id: 8, target: { volts: { x: -20, y: 5 } }, settleUs: 500, dwellUs: 2000 },
      ],
      { repeat: true },
    );
    await sleep(600);
    const from = exposures.length;
    const fault = faults.length;
    await sleep(300);
    const refusedBy = async (call: () => unknown) => {
      try {
        await call();
      } catch (e) {
        return e as Error & { code: string; index: number | null };
      }
      assert.fail("refused by the call");
    };
    const refused = [
      await refusedBy(() =>
        m.visits([
          { target: { volts: { x: 10, y: 0 } }, dwellUs: 2000 },
          { target: { volts: { x: 15, y: 0 } }, dwellUs: 2000 },
          { target: { volts: { x: 300, y: 0 } }, dwellUs: 2000 },
        ]),
      ),
      await refusedBy(() => m.follow("both", { volts: { x: 300, y: 0 } })),
    ].map((e) => ({ detail: e.code, index: e.index }));
    await sleep(600);
    const trialUs = m.probe().planning.trialMaxUs;
    assert.deepEqual(refused, [{ detail: "Range", index: 2 }, { detail: "Range", index: null }]);
    assert.deepEqual(faults.slice(fault).filter((f) => f.kind === "plan"), [], "refused before the planner");
    const tour = exposures.slice(from).filter((r) => r.origin === "visit");
    assert(tour.every((r) => r.status === "Ok" && (r.visitId === 7 || r.visitId === 8)), json(tour.map((r) => [r.visitId, r.status])));
    const before = exposures.slice(0, from).filter((r) => r.origin === "visit").slice(-10);
    const gaps = (rs: ExposureRecord[]) => {
      const opens = rs.map((r) => Number(r.plannedOpenUs));
      return Math.max(...opens.slice(1).map((o, i) => o - opens[i]!));
    };
    const gap = gaps(tour), cadence = gaps(before);
    assert(gap <= cadence * 1.5 + 1000, `tour gap ${gap} µs across the refusals (cadence ${cadence} µs)`);
    assert(m.probe().lanes.every((l) => l.state === "streaming" && l.program.kind === "tour"));
    assert.equal(m.probe().underruns, 0);
    report.push(`refused edits ${refused.map((f) => `${f.detail}@${f.index}`).join(", ")}: tour max gap ${(gap / 1e3).toFixed(1)} ms (cadence ${(cadence / 1e3).toFixed(1)} ms), trial ${trialUs.toFixed(0)} µs, ${tour.length} visits Ok`);
  }

  m.follow("both", { volts: { x: 0, y: 0 } });
  await sleep(300);

  // ---- strobed exposures name each frame's raster batch ----
  {
    const PERIOD = 30_000, PULSE = 8000;
    await strobe(PULSE);
    const stack = new BrickPipe("motion-77/raster", "raster-stack", {
      intervalsNs: [10_000_000n, 10_000_000n, 10_000_000n], pulseWidthsUs: [PULSE, PULSE, PULSE], ambient: false,
    });
    const unlink = m.linkExposures("L", stack.pipe);
    const anchor = steadyNowNs() + 150_000_000n;
    const expose = (at: bigint, program: number) =>
      [0, 1, 2].map((slot) =>
        m.expose({ cameras: ["L"], pulseUs: PULSE, atNs: at + BigInt(slot) * 10_000_000n, everyUs: PERIOD, count: 4, always: true, slot, program }));
    const ids = [...expose(anchor, 1), ...expose(anchor + BigInt(4 * PERIOD + 5000) * 1000n, 2)];
    await waitUntil(() => exposures.filter((r) => ids.includes(r.requestId!)).length >= 24, 2000, "24 exposures");
    const records = exposures.filter((r) => ids.includes(r.requestId!)).sort((a, b) => Number(a.plannedOpenUs - b.plannedOpenUs));
    assert(records.every((r) => r.status === "Ok" && r.left!.riseNs !== null), json(records.map((r) => r.status)));
    const seen: number[][] = [];
    for (const [i, r] of records.entries()) {
      if (i === 17) continue;
      seen.push(bands(await stack.push(r.left!.riseNs! + 200_000n, frame(40, r.slot!)), 3));
    }
    const full = [100, 100, 100];
    assert.deepEqual(seen.slice(2, 17), Array(15).fill(full), `stacked through the anchor change: ${json(seen)}`);
    assert.deepEqual(seen.slice(17), [[100, 40, 40], [100, 100, 40], full, full, full, full], `restart on the drop: ${json(seen)}`);
    unlink();
    stack.release();
    report.push(`raster stack: ${seen.length} strobed frames named by their exposures, anchor change kept, drop restarted`);
  }

  const counted = faults.filter((f) => f.kind !== "plan");
  assert.equal(counted.length, 0, `faults: ${json(counted)}`);
  m.close();
} finally {
  motion?.close();
  device?.close();
  await sim.quit();
}
console.log(`77-motion-programs-sim: ${report.join("; ")}`);
console.log("77-motion-programs-sim: refusals keep the tour and exposure links against the firmware OK.");
