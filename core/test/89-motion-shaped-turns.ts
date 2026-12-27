// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Fastest sawtooth and raster scans in the lifted profile under the rig's
// left mirror record, against a fake controller, checked on a forward
// simulation of the segments it played (support/motion-controller-plant.ts,
// independent of lib/Motion): inside every sweep scan() declares, the
// simulated mirror holds the row's line when the mirror's resonance sits at
// the record and 1 % and 2 % either side of it.

import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type MirrorRecord, type MotionFault, type ScanTiming, open } from "core/Motion";
import { MotionController, type PlayedSegment } from "./support/motion-controller.ts";
import { simulate } from "./support/motion-controller-plant.ts";
import { sleep } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("89-motion-shaped-turns: skipped (requires openpty)");
  process.exit(0);
}

const D_PER_VOLT = 65535 / 400;
const HZ = 319.64;
const Q = 29.65;
const CORNER_HZ = 600;
// The planner's 2 d sweep tolerance, plus the fake's tick hold against the
// record's delay.
const SWEEP_D = 2.5;
// Largest disagreement between the stream's controller clock and the fake's.
const CLOCK_US = 150;
const LANDED_US = 300_000;
const PERIODS = 3;

const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = {
  resonanceHz: bounds(HZ, 0.02),
  q: bounds(Q, 0.25),
  gainRadPerVolt: bounds(1 / 1100, 0.1),
  delayUs: bounds(25, 0.2),
  tiltLimitRad: 0.2,
};
const record: MirrorRecord = {
  x: axis,
  y: axis,
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, CORNER_HZ / 0.6], cornerPerSetting: 0.6 },
  voltageLimit: 170,
  slewVoltsPerMs: 8,
};

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
const granted = await device.enable({ profile: "lifted" });
assert.equal(granted.profile, "lifted");
const motion = open(device);
motion.setProfile(granted.profile);
motion.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records: [record, record] }, id: "shaped-turns" });
const faults: MotionFault[] = [];
motion.onFault((f) => faults.push(f));
const report: string[] = [];

/** The line of the row nearest `phase` µs into a period (mirror time), in d. */
function line(timing: ScanTiming, ampX: number, ampY: number, phase: number) {
  const stride = timing.rowUs + timing.turnUs;
  const row = Math.max(0, Math.min(timing.rows - 1, Math.round((phase - timing.rowUs / 2) / stride)));
  const u = (phase - row * stride) / timing.rowUs;
  const y = timing.rows > 1 ? -ampY + (2 * ampY * row) / (timing.rows - 1) : 0;
  return { x: (-ampX + 2 * ampX * u) * D_PER_VOLT, y: y * D_PER_VOLT, row };
}

async function scan(name: string, shape: Record<string, unknown>, periodUs: number) {
  motion.halt();
  await sleep(250);
  const anchorNs = steadyNowNs() + 50_000_000n;
  const timing = (await motion.scan("L", { shape: shape as never, center: { volts: { x: 0, y: 0 } }, fastest: { periodUs } }, { phaseAnchorNs: anchorNs })).left!;
  const anchor = fake.controllerUs(anchorNs);
  await sleep((LANDED_US + (PERIODS + 1) * periodUs) / 1000 + 300);
  const from = anchor + LANDED_US;
  const segments: PlayedSegment[] = (await fake.played(0, anchor - 100_000)).filter((s) => s.start >= anchor - 100_000);
  assert(segments.length > 0, `${name}: played`);
  const ampX = shape.ampXRad as number, ampY = (shape.ampYRad as number) ?? 0;
  const start = segments[0].start;
  const until = from + PERIODS * periodUs + timing.periodUs;
  /** Largest distance of `m` from the row lines inside the declared sweeps, periods starting `shift` µs late. */
  const deviation = (m: { x: Float64Array; y: Float64Array }, shift: number) => {
    let worst = 0;
    for (let p = 0; p < PERIODS; p++) {
      const base = anchor + shift + Math.ceil((from - anchor) / timing.periodUs + p) * timing.periodUs;
      for (const w of timing.sweeps)
        for (let t = base + w.startUs; t < base + w.startUs + w.lengthUs; t += 5) {
          const want = line(timing, ampX, ampY, t - base);
          const i = Math.round(t - start);
          worst = Math.max(worst, Math.abs(m.x[i] - want.x), Math.abs(m.y[i] - want.y));
        }
    }
    return worst;
  };
  // The stream's estimate of the controller clock differs from the fake's
  // own by tens of µs: the record's own mirror places the periods.
  const nominal = await simulate(segments, { cornerHz: CORNER_HZ, resonanceHz: HZ, q: Q }, start, until);
  let shift = 0;
  for (let s = -CLOCK_US; s <= CLOCK_US; s += 2) if (deviation(nominal, s) < deviation(nominal, shift)) shift = s;
  const worst: string[] = [];
  for (const k of [1, 0.99, 1.01, 0.98, 1.02]) {
    const m = k === 1 ? nominal : await simulate(segments, { cornerHz: CORNER_HZ, resonanceHz: HZ * k, q: Q }, start, until);
    const d = deviation(m, shift);
    worst.push(`${k}: ${d.toFixed(2)} d`);
    assert(d <= SWEEP_D, `${name}, resonance ×${k}: ${d.toFixed(2)} d from the line inside a declared sweep`);
  }
  report.push(`${name}: valid ${timing.validFraction.toFixed(3)}, clock ${shift} µs, worst ${worst.join(", ")}`);
  return timing;
}

try {
  const saw = await scan("sawtooth 3 V 40 Hz", { kind: "raster", rows: 1, rowUs: 17_500, blankUs: 0, flybackUs: 7_500, ampXRad: 3, ampYRad: 0 }, 25_000);
  assert(saw.validFraction >= 0.7, `sawtooth 3 V 40 Hz declares ${saw.validFraction}`);
  await scan("raster 4 rows 1 V 25 Hz", { kind: "raster", rows: 4, rowUs: 8_000, blankUs: 1_500, flybackUs: 2_000, ampXRad: 1, ampYRad: 0.5 }, 40_000);
  const counted = faults.filter((f) => (f.source === "planner" || f.kind === "refused") && f.kind !== "halt");
  assert.equal(counted.length, 0, `planner faults: ${JSON.stringify(counted, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`89-motion-shaped-turns: ${report.join("; ")}`);
console.log("89-motion-shaped-turns: the simulated mirror holds every declared sweep with the resonance off the record by up to 2 % OK.");
