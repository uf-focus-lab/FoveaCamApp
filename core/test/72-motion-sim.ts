// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The motion stream against the real firmware in the simulator
// (test/build/fovea-fw-sim, or FOVEA_FW_SIM): a three-target tour delivers
// every visit's exposure at 8 Hz or more per target, each window judged
// settled by the nominal mirror; with the mirror model
// and the lifted profile requested, the firmware (no records stored) grants
// baseline and the same tour runs on the baseline plant; and the densest snake raster streams
// without underrun while the controller loop keeps its gap.
// Skips when the simulator is not built.
// Run UNSANDBOXED: node core/test/72-motion-sim.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Device } from "core/Controller";
import { type ExposureRecord, type MirrorRecord, type MotionFault, open } from "core/Motion";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`72-motion-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const PULSE_US = 2000;
const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
let device: InstanceType<typeof Device> | null = null;
let motion: ReturnType<typeof open> | null = null;
const report: string[] = [];

try {
  device = new Device(await sim.pty());
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  for (const cam of ["L", "R"]) await sim.ctl(`strobe ${cam} 30 ${PULSE_US - 20} 5`);
  await device.enable();
  motion = open(device);
  const m = motion;
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => faults.push(f));

  // ---- three-target tour ----
  {
    const targets = [
      { x: -8, y: 0 },
      { x: 8, y: 4 },
      { x: 0, y: -6 },
    ];
    await m.visits(
      targets.map((volts, id) => ({ id, target: { volts }, settleUs: 2000, dwellUs: PULSE_US })),
      { repeat: true },
    );
    await waitUntil(() => exposures.length > 10, 3000, "first tour exposures");
    const from = exposures.length;
    const t0 = Date.now();
    await sleep(3000);
    const seconds = (Date.now() - t0) / 1000;
    const window = exposures.slice(from);
    const bad = window.filter((r) => r.status !== "Ok");
    assert.equal(bad.length, 0, `visit exposures not Ok: ${bad.map((r) => `${r.id}:${r.status}`).join()}`);
    const ids = window.map((r) => r.id).sort((a, b) => a - b);
    for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, `trigger ${ids[i - 1] + 1} missing`);
    for (const id of [0, 1, 2]) {
      const mine = window.filter((r) => r.visitId === id).map((r) => Number(r.triggerUs));
      const rate = mine.length / seconds;
      let gap = 0;
      for (let i = 1; i < mine.length; i++) gap = Math.max(gap, mine[i] - mine[i - 1]);
      assert(rate >= 8, `target ${id} at ${rate.toFixed(1)} Hz`);
      assert(gap < 150_000, `target ${id} max gap ${gap} µs`);
      report.push(`target ${id} ${rate.toFixed(1)} Hz, max gap ${(gap / 1e3).toFixed(1)} ms`);
      for (const r of window.filter((x) => x.visitId === id))
        for (const eye of [r.left!, r.right!]) {
          assert(eye.riseNs !== null, "strobe edges in host time");
          assert(Math.abs(eye.atRise.x / 163.8375 - targets[id].x) < 0.1, `on target at rise: ${eye.atRise.x}`);
          assert(Math.abs(eye.atFall.y / 163.8375 - targets[id].y) < 0.1, `on target at fall: ${eye.atFall.y}`);
        }
    }
  }

  // ---- mirror model, lifted requested ----
  {
    const axis = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
    const record: MirrorRecord = {
      x: axis,
      y: axis,
      filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0], cornerPerSetting: 0.6 },
      voltageLimit: 170,
      slewVoltsPerMs: 8,
    };
    m.halt();
    await device.disable();
    await sleep(600);
    const granted = await device.enable({ profile: "lifted" });
    assert.equal(granted.profile, "baseline", `no mirror records stored, yet lifted granted (${granted.grant})`);
    m.setProfile(granted.profile);
    m.setCalibration({ mirror: { records: [record, record] }, id: "sim-model" });
    const targets = [
      { x: -8, y: 0 },
      { x: 8, y: 4 },
      { x: 0, y: -6 },
    ];
    const first = exposures.length;
    await m.visits(
      targets.map((volts, id) => ({ id, target: { volts }, dwellUs: PULSE_US })),
      { repeat: true },
    );
    await waitUntil(() => exposures.length > first + 10, 3000, "first model tour exposures");
    const from = exposures.length;
    const t0 = Date.now();
    await sleep(3000);
    const seconds = (Date.now() - t0) / 1000;
    const window = exposures.slice(from);
    const bad = window.filter((r) => r.status !== "Ok");
    assert.equal(bad.length, 0, `model tour exposures not Ok: ${bad.map((r) => `${r.id}:${r.status}`).join()}`);
    const rates: string[] = [];
    let gap = 0;
    for (const id of [0, 1, 2]) {
      const mine = window.filter((r) => r.visitId === id).map((r) => Number(r.triggerUs));
      for (let i = 1; i < mine.length; i++) gap = Math.max(gap, mine[i] - mine[i - 1]);
      rates.push((mine.length / seconds).toFixed(1));
      assert(mine.length / seconds >= 10, `model target ${id} at ${(mine.length / seconds).toFixed(1)} Hz`);
    }
    for (const r of window) {
      assert.equal(r.profile, "baseline");
      const target = targets[r.visitId!];
      for (const eye of [r.left!, r.right!]) {
        assert(eye.lagUs.x > 5000, `baseline model lag ${eye.lagUs.x} µs`);
        for (const s of eye.mirror)
          assert(Math.abs(s.x / 163.8375 - target.x) < 0.01 && Math.abs(s.y / 163.8375 - target.y) < 0.01, "intended mirror on target");
      }
    }
    report.push(`model tour (baseline granted for lifted) ${rates.join("/")} Hz, max gap ${(gap / 1e3).toFixed(1)} ms`);
    m.halt();
    m.setCalibration({ id: "ideal" });
  }

  // ---- densest snake raster ----
  {
    await m.scan("both", {
      shape: { kind: "snake", rows: 64, rowUs: 1000, blankUs: 100, flybackUs: 100, ampXRad: 0.2, ampYRad: 0.2, rampUs: 0 },
      fastest: true,
    });
    await sleep(1000);
    const before = m.probe();
    const t0 = Date.now();
    await sleep(3000);
    const probe = m.probe();
    const seconds = (Date.now() - t0) / 1000;
    const packets = (probe.segmentPackets - before.segmentPackets) / seconds;
    const segments = (probe.segments - before.segments) / seconds;
    assert.equal(probe.underruns, 0, `underrun: ${JSON.stringify(faults, (_, v) => (typeof v === "bigint" ? Number(v) : v))} ${JSON.stringify({ ...probe, loop: undefined, clock: undefined })}`);
    assert(probe.lanes.every((l) => l.state === "streaming"), "both lanes streaming");
    assert(probe.lanes.every((l) => l.minDepthUs! > 100_000), `periodic depth ${probe.lanes.map((l) => l.minDepthUs)}`);
    assert(probe.controller.maxLoopGapUs < 1000, `controller loop gap ${probe.controller.maxLoopGapUs} µs`);
    report.push(
      `snake: ${packets.toFixed(0)} SEGMENTS/s (${segments.toFixed(0)} segments/s), controller max loop gap ${probe.controller.maxLoopGapUs} µs, ` +
        `min depth ${(Math.min(...probe.lanes.map((l) => l.minDepthUs!)) / 1e3).toFixed(0)} ms, loop util ${(probe.loop.utilization * 100).toFixed(1)}%`,
    );
  }

  const counted = faults.filter((f) => f.kind !== "plan");
  assert.equal(counted.length, 0, `faults: ${JSON.stringify(counted, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);

  m.close();
  const state = await device.state();
  assert(state.lanes.every((l) => l.playingSeq === l.tailSeq), "close leaves the lanes idle");
} finally {
  motion?.close();
  device?.close();
  await sim.quit();
}
console.log(`72-motion-sim: ${report.join("; ")}`);
console.log("72-motion-sim: tour and snake raster against the firmware OK.");
