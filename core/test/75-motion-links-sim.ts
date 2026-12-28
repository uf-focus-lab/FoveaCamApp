// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Native links, per-lane halt and repeating exposures against the real
// firmware in the simulator (test/build/fovea-fw-sim, or FOVEA_FW_SIM): a
// synthetic brick feeds a track at 500 Hz with no JS in the loop; halting
// one lane leaves the other streaming at depth without a HALT; a 100 Hz
// repeating exposure fires exactly 500 strobed exposures 10 ms apart; a
// cancel mid-run stops it. Skips when the simulator is not built.
// Run UNSANDBOXED: node core/test/75-motion-links-sim.ts
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { __testTrackSource, type ExposureRecord, type MotionFault, open } from "core/Motion";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`75-motion-links-sim: skipped (fovea-fw-sim not built at ${binary})`);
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
  let callbacks = 0;
  m.onExposure((r) => {
    callbacks++;
    exposures.push(r);
  });
  m.onFault((f) => {
    callbacks++;
    faults.push(f);
  });
  const inputs = () => {
    const loop = m.probe().loop;
    return { call: loop.inputs.input?.count ?? 0, link: loop.inputs.link?.count ?? 0 };
  };

  // ---- a track at 500 Hz from a native brick ----
  {
    const source = __testTrackSource({ rateHz: 500, direction: { x: -4, y: 2 }, velocity: { x: 2, y: -1 }, maxAgeUs: 50_000 });
    m.follow("both", { track: 1 });
    const unlink = m.linkTrack(1, source);
    await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
    await sleep(300);
    m.probe();
    const before = inputs();
    const calls = callbacks;
    const t0 = Date.now();
    await sleep(3000);
    const seconds = (Date.now() - t0) / 1000;
    const after = inputs();
    const probe = m.probe();
    assert.equal(after.call, before.call, "no JS input");
    assert.equal(callbacks, calls, `no JS callback: ${JSON.stringify(faults.slice(-3), (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
    const rate = (after.link - before.link) / seconds;
    assert(rate > 450, `linked updates ${rate.toFixed(0)}/s`);
    assert.equal(probe.underruns, 0);
    assert(probe.lanes.every((l) => l.state === "streaming"));
    const now = steadyNowNs();
    const a = m.poseAt(now - 500_000_000n)!.left!.volts;
    const b = m.poseAt(now)!.left!.volts;
    const err = Math.max(Math.abs((b.x - a.x) / 0.5 - 2), Math.abs((b.y - a.y) / 0.5 + 1));
    assert(err < 0.05, `following at 2, -1 V/s within ${err.toFixed(3)}`);
    report.push(
      `linkTrack ${rate.toFixed(0)} updates/s, 0 JS calls, ` +
        `planning max ${probe.planning.maxUs.toFixed(0)} µs, loop util ${(probe.loop.utilization * 100).toFixed(1)}%, ` +
        `controller max loop gap ${probe.controller.maxLoopGapUs} µs`,
    );

    // ---- halt one lane, the other keeps streaming ----
    unlink();
    source.release();
    m.setTrack(1, { direction: { x: 0, y: 0 }, velocity: { x: 2, y: -1 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
    await sleep(200);
    m.halt("L");
    await sleep(300);
    m.probe();
    await sleep(1000);
    const held = m.probe();
    assert.equal(held.lanes[0].state, "idle");
    assert.equal(held.lanes[1].state, "streaming");
    assert(held.lanes[1].minDepthUs! > 20_000, `R depth ${held.lanes[1].minDepthUs}`);
    assert.equal(held.underruns, 0);
    const state = await device.state();
    assert.equal(state.lanes[0].playingSeq, state.lanes[0].tailSeq, "L drained to rest");
    report.push(`halt L: R min depth ${(held.lanes[1].minDepthUs! / 1e3).toFixed(1)} ms`);
    m.halt();
    await sleep(200);
  }

  // ---- 100 Hz repeating exposure ----
  {
    m.follow("both", { volts: { x: 4, y: -2 } });
    await sleep(300);
    const from = exposures.length;
    const id = m.expose({ cameras: ["L", "R"], pulseUs: PULSE_US, rateHz: 100, count: 500 });
    await sleep(5000);
    await waitUntil(() => exposures.filter((r) => r.requestId === id).length >= 500, 1000, "500 exposures");
    await sleep(200);
    const mine = exposures.slice(from).filter((r) => r.requestId === id);
    assert.equal(mine.length, 500, `exactly 500: ${mine.length}`);
    const bad = mine.filter((r) => r.status !== "Ok");
    assert.equal(bad.length, 0, `not Ok: ${bad.map((r) => `${r.occurrence}:${r.status}`).join()}`);
    mine.sort((a, b) => a.occurrence - b.occurrence);
    let jitter = 0;
    for (let k = 0; k < mine.length; k++) {
      assert.equal(mine[k].occurrence, k);
      if (!k) continue;
      assert.equal(Number(mine[k].plannedOpenUs - mine[k - 1].plannedOpenUs), 10_000);
      jitter = Math.max(jitter, Math.abs(Number(mine[k].triggerUs - mine[k - 1].triggerUs) - 10_000));
    }
    assert(jitter <= 100, `trigger spacing jitter ${jitter} µs`);
    for (const r of mine)
      for (const eye of [r.left!, r.right!]) {
        assert(eye.riseNs !== null, "strobed");
        assert(Math.abs(eye.atRise.x / 163.8375 - 4) < 0.05);
      }
    report.push(`repeat 100 Hz x 500: all Ok, open spacing exact, trigger jitter ${jitter} µs`);
  }

  // ---- cancel mid-run ----
  {
    const from = exposures.length;
    const id = m.expose({ cameras: ["R"], pulseUs: PULSE_US, everyUs: 5000 });
    await sleep(1000);
    m.cancelExposure(id);
    const cancelled = steadyNowNs();
    await sleep(400);
    const mine = exposures.slice(from).filter((r) => r.requestId === id);
    assert(mine.length >= 180, `fired before the cancel: ${mine.length}`);
    const after = mine.filter((r) => r.triggerNs !== null && r.triggerNs > cancelled + 15_000_000n);
    assert.equal(after.length, 0, `fired after the cancel: ${after.length}`);
    assert(mine.every((r) => r.status === "Ok"), mine.map((r) => r.status).join());
    assert.equal(m.probe().repeats, 0);
    report.push(`cancel after ${mine.length} exposures`);
  }

  const counted = faults.filter((f) => f.kind !== "plan");
  assert.equal(counted.length, 0, `faults: ${JSON.stringify(counted, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
  m.close();
} finally {
  motion?.close();
  device?.close();
  await sim.quit();
}
console.log(`75-motion-links-sim: ${report.join("; ")}`);
console.log("75-motion-links-sim: native links, per-lane halt and repeating exposures against the firmware OK.");
