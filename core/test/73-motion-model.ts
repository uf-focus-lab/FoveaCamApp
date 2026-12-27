// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Model-based planning per profile against a fake controller, checked on a
// forward simulation of the segments it played (support/motion-controller-
// plant.ts, independent of lib/Motion): ring amplitude flat at 20 and 50 Hz
// in the lifted and the baseline profile, a three-target tour in each with
// the mirror on target through every exposure window, a profile switch while
// streaming, planner refusals thrown with the kernel's fault name, and the
// planning time per replan from probe(). The ideal plant at 50 Hz in baseline
// is reported as the uncompensated reference. Against the firmware simulator
// (test/build/fovea-fw-sim, or FOVEA_FW_SIM), with Mirror and Binding records
// stored and bound, lifted is granted and rings and a tour run in it within
// the guard envelope, without a Guard intervention.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MirrorRecord, type MotionFault, open } from "core/Motion";
import { MotionController, type PlayedSegment } from "./support/motion-controller.ts";
import { type PhysicalAxis, simulate } from "./support/motion-controller-plant.ts";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./support/motion-controller-records.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("73-motion-model: skipped (requires openpty)");
  process.exit(0);
}

const D_PER_VOLT = 65535 / 400;
const RING_V = 2;
const SETTLE_US = 250_000;
// Mirror error inside a window: the exposed fitting tolerance plus rounding.
const WINDOW_D = 3;
const AMPLITUDE = WINDOW_D / (RING_V * D_PER_VOLT);

const axis = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
const record: MirrorRecord = {
  x: axis,
  y: axis,
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0], cornerPerSetting: 0.6 },
  voltageLimit: 170,
  slewVoltsPerMs: 8,
};
const physical: Record<"baseline" | "lifted", PhysicalAxis> = {
  baseline: { cornerHz: 72, resonanceHz: 317, q: 13 },
  lifted: { cornerHz: 0, resonanceHz: 317, q: 13 },
};
const modelled = {
  eyeModels: ["identity", "identity"] as ["identity", "identity"],
  mirror: { records: [record, record] as [MirrorRecord, MirrorRecord] },
  id: "model-test",
};

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
const granted = await device.enable({ profile: "lifted" });
assert.equal(granted.profile, "lifted");
const motion = open(device);
motion.setProfile(granted.profile);
motion.setCalibration(modelled);
const exposures: ExposureRecord[] = [];
const faults: MotionFault[] = [];
motion.onExposure((r) => exposures.push(r));
motion.onFault((f) => faults.push(f));
// A Late refusal is retried with a longer lead.
const LATE = 6;
const report: string[] = [];
const fmt = (v: number, digits = 2) => v.toFixed(digits);

const controllerNow = () => fake.controllerUs(steadyNowNs());
/** Host time at a controller time, from the fake's own clock. */
const hostAt = (us: number) => {
  const h = steadyNowNs();
  return h + BigInt(Math.round((us - fake.controllerUs(h)) * 1000));
};

async function playedFrom(lane: number, from: number): Promise<PlayedSegment[]> {
  return (await fake.played(lane, from)).filter((s) => s.start >= from);
}

async function rest() {
  motion.halt();
  await sleep(250);
}

async function ring(profile: "baseline" | "lifted", hz: number) {
  await rest();
  const from = controllerNow();
  const periodUs = Math.round(1e6 / hz);
  await motion.scan("both", { shape: { kind: "ring", periodUs, ampRad: RING_V } });
  await sleep((SETTLE_US + 2 * periodUs) / 1000 + 300);
  const segments = await playedFrom(0, from);
  assert(segments.length > 0, "ring played");
  const start = segments[0].start;
  const open = start + SETTLE_US;
  const close = open + 2 * periodUs;
  const m = await simulate(segments, physical[profile], start, close);
  let radius = 0;
  let n = 0;
  for (let t = open; t < close; t += 10, n++) {
    const i = Math.round(t - start);
    radius += Math.hypot(m.x[i], m.y[i]);
  }
  const amplitude = radius / n / (RING_V * D_PER_VOLT);
  let track = 0;
  for (let t = open; t < close; t += periodUs / 25) {
    const pose = motion.poseAt(hostAt(t))!;
    const i = Math.round(pose.controllerUs - start);
    const intended = pose.left!.mirror!.d;
    track = Math.max(track, Math.abs(m.x[i] - intended.x), Math.abs(m.y[i] - intended.y));
  }
  return { amplitude, track };
}

async function tour(profile: "baseline" | "lifted") {
  await rest();
  const from = controllerNow();
  const targets = [
    { x: -8, y: 0 },
    { x: 8, y: 4 },
    { x: 0, y: -6 },
  ];
  const first = exposures.length;
  await motion.visits(
    targets.map((volts, id) => ({ id, target: { volts }, dwellUs: 2000 })),
    { repeat: true },
  );
  await sleep(1500);
  motion.halt();
  const mine = exposures.slice(first).filter((r) => r.origin === "visit" && r.status === "Ok");
  const window = mine.filter((r) => Number(r.plannedOpenUs) > from + 300_000);
  const seconds = 1.2;
  const rates: number[] = [];
  let gap = 0;
  for (const id of [0, 1, 2]) {
    const opens = window.filter((r) => r.visitId === id).map((r) => Number(r.plannedOpenUs));
    rates.push(opens.length / seconds);
    for (let i = 1; i < opens.length; i++) gap = Math.max(gap, opens[i] - opens[i - 1]);
  }
  const segments = [await playedFrom(0, from), await playedFrom(1, from)];
  const start = Math.min(segments[0][0].start, segments[1][0].start);
  const last = Math.max(...window.map((r) => Number(r.plannedOpenUs) + r.pulseUs));
  const sims = await Promise.all(segments.map((s) => simulate(s, physical[profile], start, last + 1)));
  let error = 0;
  for (const r of window) {
    assert.equal(r.profile, profile);
    const target = targets[r.visitId!];
    for (const [lane, eye] of [r.left!, r.right!].entries()) {
      const first = eye.mirror[0], last = eye.mirror.at(-1);
      assert(first && last && first.tUs <= eye.riseUs && last.tUs >= eye.fallUs, "intended mirror path covers the window");
      for (const m of eye.mirror)
        assert(Math.abs(m.x - target.x * D_PER_VOLT) < 1 && Math.abs(m.y - target.y * D_PER_VOLT) < 1, "intended on target");
      const open = Number(r.plannedOpenUs);
      for (let t = open; t < open + r.pulseUs; t += 10) {
        const i = Math.round(t - start);
        error = Math.max(error, Math.abs(sims[lane].x[i] - target.x * D_PER_VOLT), Math.abs(sims[lane].y[i] - target.y * D_PER_VOLT));
      }
    }
  }
  return { rates, gap, error, count: window.length };
}

/** Planning time per replan while following a moving track, then while touring. */
async function planning(profile: "baseline" | "lifted") {
  await rest();
  motion.probe();
  motion.follow("both", { volts: { x: 0, y: 0 } });
  await sleep(200);
  const before = await fake.query();
  const underruns = before.lanes.reduce((n, l) => n + l.underruns, 0);
  for (let k = 0; k < 20; k++) {
    motion.setTrack(1, { direction: { x: 0.004 * k, y: 0 }, velocity: { x: 0.1, y: 0 }, atNs: steadyNowNs(), maxAgeUs: 60e6 });
    motion.follow("both", { track: 1 });
    await sleep(40);
  }
  const following = motion.probe().planning;
  for (let k = 0; k < 10; k++) {
    await motion.visits([0, 1, 2].map((id) => ({ id, target: { volts: { x: 4 * id - 4 + 0.1 * k, y: 0 } }, dwellUs: 2000 })), { repeat: true });
    await sleep(60);
  }
  const touring = motion.probe().planning;
  report.push(
    `${profile} planning per replan: following max ${fmt(following.maxUs, 0)} µs, touring max ${fmt(touring.maxUs, 0)} µs, ` +
      `mean ${fmt(touring.meanUs, 0)} µs over ${touring.count}, lead ${fmt(touring.leadUs, 0)} µs`,
  );
  assert(touring.count > 20 && touring.maxUs > 0 && touring.leadUs >= 3000);
  const q = await fake.query();
  const statuses = q.log.segments.slice(before.log.segments.length).map((x) => x.status).filter((x) => x);
  assert.equal(q.lanes.reduce((n, l) => n + l.underruns, 0), underruns, `no underrun while replanning (refusals ${statuses}, late retries ${motion.probe().lateRetries}, faults ${faults.slice(-6).map((f) => f.kind + ":" + f.detail)})`);
}

try {
  // ---- a ring too fast for the caps flies smaller; one past the range is refused ----
  {
    const fast = { kind: "ring" as const, periodUs: 2500, ampRad: 30 };
    const flown = await motion.scan("both", { shape: fast });
    assert([flown.left!, flown.right!].every((t) => t.reach > 0 && t.reach < 1), "a ring past the caps flies smaller");
    const range = (e: Error & { code?: string }) => e.code === "Range";
    const wide = { ...fast, ampRad: 400 };
    await assert.rejects(motion.scan("both", { shape: wide }), range);
    await assert.rejects(motion.visits([{ target: { angles: { x: 0, y: 0 } }, shape: wide, dwellUs: 1000 }]), range);
    assert.throws(() => motion.setCalibration({ ...modelled, lagUs: 1000 }), /lagUs/);
  }

  // ---- lifted: ring amplitude and tour ----
  await waitUntil(() => motion.probe().profile === "lifted", 2000, "lifted profile");
  const lagLifted = motion.probe().lanes[0].lagUs.x;
  for (const hz of [20, 50]) {
    const r = await ring("lifted", hz);
    report.push(`lifted ring ${hz} Hz amplitude ${fmt(r.amplitude, 4)} tracking ${fmt(r.track)} d`);
    assert(Math.abs(r.amplitude - 1) <= AMPLITUDE, `lifted ${hz} Hz amplitude ${r.amplitude}`);
    assert(r.track <= WINDOW_D, `lifted ${hz} Hz tracking ${r.track} d`);
  }
  {
    const t = await tour("lifted");
    report.push(`lifted tour ${t.rates.map((r) => fmt(r, 1)).join("/")} visits/s, max gap ${fmt(t.gap / 1e3, 1)} ms, window error ${fmt(t.error)} d`);
    assert(t.count > 0 && t.error <= WINDOW_D, `lifted tour window error ${t.error} d`);
  }
  await planning("lifted");

  // ---- profile switch while streaming ----
  {
    await motion.scan("both", { shape: { kind: "ring", periodUs: 20_000, ampRad: RING_V } });
    await sleep(300);
    const before = (await fake.query()).log.segments.length;
    const underruns = (await fake.query()).lanes.reduce((n, l) => n + l.underruns, 0);
    await fake.set({ profile: 0 });
    motion.setProfile("baseline");
    await waitUntil(() => motion.probe().profile === "baseline", 2000, "baseline profile");
    await sleep(500);
    const q = await fake.query();
    const after = q.log.segments.slice(before);
    assert(after.length > 0 && after.every((s) => s.status === 0 || s.status === LATE), `segments refused after the switch: ${after.filter((s) => s.status).map((s) => s.status)}`);
    assert.equal(q.lanes.reduce((n, l) => n + l.underruns, 0), underruns, "no underrun through the switch");
    assert(motion.probe().lanes.every((l) => l.state === "streaming"), "streaming in baseline");
    const lagged = () => motion.probe().lanes.every((l) => l.lagUs.x > lagLifted + 3000);
    await waitUntil(lagged, 3000, "baseline lag includes the driver filter").catch(() => {});
    const lagBaseline = motion.probe().lanes[0].lagUs.x;
    report.push(`lag lifted ${fmt(lagLifted, 0)} µs, baseline ${fmt(lagBaseline, 0)} µs`);
    assert(lagBaseline > lagLifted + 3000, `baseline lag includes the driver filter: ${lagBaseline} µs`);
  }

  // ---- baseline: ring amplitude and tour ----
  for (const hz of [20, 50]) {
    const r = await ring("baseline", hz);
    report.push(`baseline ring ${hz} Hz amplitude ${fmt(r.amplitude, 4)} tracking ${fmt(r.track)} d`);
    assert(Math.abs(r.amplitude - 1) <= AMPLITUDE, `baseline ${hz} Hz amplitude ${r.amplitude}`);
    assert(r.track <= WINDOW_D, `baseline ${hz} Hz tracking ${r.track} d`);
  }
  {
    const t = await tour("baseline");
    report.push(`baseline tour ${t.rates.map((r) => fmt(r, 1)).join("/")} visits/s, max gap ${fmt(t.gap / 1e3, 1)} ms, window error ${fmt(t.error)} d`);
    assert(t.count > 0 && t.error <= WINDOW_D, `baseline tour window error ${t.error} d`);
  }
  await planning("baseline");

  // ---- the ideal plant at 50 Hz in baseline, for reference ----
  {
    motion.setCalibration({ eyeModels: ["identity", "identity"], id: "ideal" });
    const r = await ring("baseline", 50);
    report.push(`ideal plant, baseline ring 50 Hz amplitude ${fmt(r.amplitude, 4)}`);
    assert(r.amplitude < 0.95, "the uncompensated ring loses amplitude");
  }

  const counted = faults.filter((f) => (f.source === "planner" || f.kind === "refused") && f.kind !== "halt");
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
// ---- lifted against the firmware: stored records, BIND, granted lifted ----
const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  report.push(`firmware lifted cases skipped (fovea-fw-sim not built at ${binary})`);
} else {
  const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
  const simDevice = new Device(await sim.pty());
  let simMotion: ReturnType<typeof open> | null = null;
  try {
    await withTimeout(simDevice.verifyVersion(), 5000, "verifyVersion");
    for (const cam of ["L", "R"]) await sim.ctl(`strobe ${cam} 30 1980 5`);
    const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
    const stored: MirrorRecord = {
      ...record,
      x: { ...axis, resonanceHz: bounds(317, 0.02), q: bounds(13, 0.1), gainRadPerVolt: bounds(1 / 1100, 0.05), delayUs: bounds(25, 0.2) },
      y: { ...axis, resonanceHz: bounds(317, 0.02), q: bounds(13, 0.1), gainRadPerVolt: bounds(1 / 1100, 0.05), delayUs: bounds(25, 0.2) },
      filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 5000], cornerPerSetting: 0.6 },
    };
    const serials: [number, number, number] = [101, 102, 103];
    const ids = { L: recordId("mirror-L"), R: recordId("mirror-R") };
    const throttle = () => sleep(110);
    await commitRecord(simDevice, mirrorRecordBytes(stored, "L", serials[0], ids.L));
    await throttle();
    await commitRecord(simDevice, mirrorRecordBytes(stored, "R", serials[1], ids.R));
    await throttle();
    await commitRecord(simDevice, bindingRecordBytes(serials, ids, recordId("binding")));
    await throttle();
    const bound = await simDevice.bind({ serials });
    assert.deepEqual(bound.results, ["match", "match", "match"]);
    const lifted = await simDevice.enable({ profile: "lifted" });
    assert.deepEqual(lifted, { enabled: true, profile: "lifted", grant: "granted" });

    simMotion = open(simDevice);
    const m = simMotion;
    const simExposures: ExposureRecord[] = [];
    const simFaults: MotionFault[] = [];
    m.onExposure((r) => simExposures.push(r));
    m.onFault((f) => simFaults.push(f));
    m.setProfile(lifted.profile);
    m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records: [stored, stored] }, id: "sim-lifted" });
    const envelope = [0, 0];
    const peak = () => m.probe().controller.envelopePeak.forEach((v, i) => (envelope[i] = Math.max(envelope[i], v)));

    for (const hz of [20, 50]) {
      await m.scan("both", { shape: { kind: "ring", periodUs: Math.round(1e6 / hz), ampRad: RING_V } });
      await sleep(300);
      peak();
      envelope.fill(0);
      for (let k = 0; k < 10; k++) {
        await sleep(100);
        peak();
      }
      const probe = m.probe();
      assert(probe.lanes.every((l) => l.state === "streaming"), `lifted ${hz} Hz ring streaming: ${probe.lanes.map((l) => l.state)}`);
      assert(envelope.every((v) => v > 0 && v < 1000), `lifted ${hz} Hz ring envelope ${envelope}`);
      report.push(`firmware lifted ring ${hz} Hz envelope peak ${envelope.map((v) => fmt(v / 10, 1)).join("/")}%`);
    }

    const targets = [
      { x: -8, y: 0 },
      { x: 8, y: 4 },
      { x: 0, y: -6 },
    ];
    await m.visits(targets.map((volts, id) => ({ id, target: { volts }, dwellUs: 2000 })), { repeat: true });
    await sleep(500);
    peak();
    envelope.fill(0);
    const from = simExposures.length;
    const t0 = Date.now();
    for (let k = 0; k < 20; k++) {
      await sleep(100);
      peak();
    }
    const seconds = (Date.now() - t0) / 1000;
    const window = simExposures.slice(from).filter((r) => r.origin === "visit");
    const bad = window.filter((r) => r.status !== "Ok");
    assert.equal(bad.length, 0, `lifted tour exposures: ${bad.map((r) => r.status)}`);
    const rates = [0, 1, 2].map((id) => window.filter((r) => r.visitId === id).length / seconds);
    assert(rates.every((r) => r >= 20), `lifted tour rates ${rates}`);
    assert(window.every((r) => r.profile === "lifted"));
    assert(envelope.every((v) => v > 0 && v < 1000), `lifted tour envelope ${envelope}`);
    report.push(
      `firmware lifted tour ${rates.map((r) => fmt(r, 1)).join("/")} visits/s, envelope peak ${envelope.map((v) => fmt(v / 10, 1)).join("/")}%`,
    );
    m.halt();
    await sleep(100);
    const state = await simDevice.state();
    const rest = m.poseAt(steadyNowNs())!;
    for (const [lane, eye] of [rest.left!, rest.right!].entries())
      assert.deepEqual({ x: eye.d.x, y: eye.d.y }, { x: state.lanes[lane].x, y: state.lanes[lane].y }, "poseAt rests on the lifted brake's tail pose");
    const guard = simFaults.filter((f) => f.kind === "guardClamped");
    assert.equal(guard.length, 0, "no guard clamp");
    const planner = simFaults.filter((f) => (f.source === "planner" || f.kind === "refused") && f.kind !== "halt");
    assert.equal(planner.length, 0, `planner faults: ${planner.map((f) => `${f.kind}:${f.detail}`)}`);
  } finally {
    simMotion?.close();
    simDevice.close();
    await sim.quit();
  }
}

console.log(`73-motion-model: ${report.join("; ")}`);
console.log("73-motion-model: rings, tours, profile switch, refusals, planning time and lifted against the firmware OK.");
