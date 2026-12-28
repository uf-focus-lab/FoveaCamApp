// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the firmware simulator: a visit's shape is flown during its
// exposure. A ring of ratio 0 (a line) and 1 (a circle) around a volts
// target, with and without a code anchor, under the identity calibration and
// under a mirror model: the intended mirror path inside each strobed window
// spans the shape's amplitude, and the played command moves with it.
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type Calibration, type ExposureRecord, type MirrorRecord, type MotionFault, open } from "core/Motion";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`86-motion-shaped-visits-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const D_PER_VOLT = 163.8375;
const CENTER = { x: 3, y: 2 };
const AMP_V = 1;
const PERIOD_US = 40_000;
const axis = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
const record: MirrorRecord = {
  x: axis,
  y: axis,
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 },
  voltageLimit: 170,
  slewVoltsPerMs: 8,
};
const calibrations: Record<string, Calibration> = {
  identity: { eyeModels: ["identity", "identity"], id: "shaped-identity" },
  model: { eyeModels: ["identity", "identity"], mirror: { records: [record, record] }, id: "shaped-model" },
};

const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
const device = new Device(await sim.pty());
const report: string[] = [];
try {
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  await device.enable();
  await sim.ctl(`strobe L 30 ${PERIOD_US - 20} 5`);
  const m = open(device);
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => faults.push(f));
  try {
    for (const [name, calibration] of Object.entries(calibrations)) {
      m.setCalibration(calibration);
      m.follow("L", { volts: CENTER });
      await waitUntil(() => m.probe().lanes[0].state === "streaming", 3000, "streaming");
      await sleep(300);
      for (const ratio of [0, 1])
        for (const anchored of [false, true]) {
          const label = `${name} ratio ${ratio}${anchored ? " anchored" : ""}`;
          const origin = steadyNowNs() + 100_000_000n;
          const from = exposures.length;
          const clock = m.probe().clock;
          const anchorUs = clock.refControllerUs + (Number(origin - clock.refHostNs) / 1000) * (1 + clock.driftPpm / 1e6);
          await m.visits(
            [
              {
                id: 1,
                eye: "L",
                cameras: ["L"],
                target: { volts: CENTER },
                shape: { kind: "ring", periodUs: PERIOD_US, ampRad: AMP_V, ratio, axisRad: 0 },
                phaseAnchorNs: origin,
                settleUs: 20_000,
                dwellUs: PERIOD_US,
                ...(anchored ? { codePeriodUs: PERIOD_US, codeAnchorNs: origin } : {}),
              },
            ],
            { repeat: true },
          );
          await waitUntil(() => exposures.slice(from).filter((r) => r.status === "Ok").length >= 3, 3000, label);
          const r = exposures.slice(from).filter((r) => r.status === "Ok").at(-1)!;
          const eye = r.left!;
          const inside = eye.mirror.filter((p) => p.tUs >= eye.riseUs && p.tUs <= eye.fallUs);
          assert(inside.length > 20, `${label}: mirror samples in the window: ${inside.length}`);
          const span = (k: "x" | "y") => (Math.max(...inside.map((p) => p[k])) - Math.min(...inside.map((p) => p[k]))) / D_PER_VOLT;
          const played = (k: "x" | "y") => {
            const v = eye.segments.flatMap((s) => [s.p0[k], s.p1[k], s.p2[k], s.p3[k]]);
            return (Math.max(...v) - Math.min(...v)) / D_PER_VOLT;
          };
          const sx = span("x"), sy = span("y");
          // A full period: the line spans 2A along x; the circle 2A on both axes.
          assert(sx > 1.8 * AMP_V && sx < 2.2 * AMP_V, `${label}: x span ${sx} V`);
          if (ratio === 0) assert(sy < 0.05, `${label}: y span ${sy} V`);
          else assert(sy > 1.8 * AMP_V && sy < 2.2 * AMP_V, `${label}: y span ${sy} V`);
          assert(played("x") > 1.8 * AMP_V, `${label}: played x span ${played("x")} V`);
          if (anchored) {
            // Windows open on the code boundaries of the anchor as the clock
            // model mapped it when the tour was planned; on the host they
            // hold only as well as that model, which 71-motion-clock judges.
            const ok = exposures.slice(from).filter((x) => x.status === "Ok");
            for (const x of ok) {
              const late = Number(x.triggerUs - x.plannedOpenUs);
              assert(late >= 0 && late < 50, `${label}: fires ${late} µs after its planned open`);
              const us = ((Number(x.plannedOpenUs) - anchorUs) % PERIOD_US + PERIOD_US) % PERIOD_US;
              const phase = Math.min(us, PERIOD_US - us);
              assert(phase < 20, `${label}: opens on the code clock, phase ${phase.toFixed(0)} µs`);
            }
          }
          report.push(`${label}: ${sx.toFixed(2)} × ${sy.toFixed(2)} V`);
          m.follow("L", { volts: CENTER });
          await sleep(200);
        }
    }
    const planner = faults.filter((f) => f.source === "planner" || f.kind === "refused");
    assert.deepEqual(planner, [], JSON.stringify(planner));
  } finally {
    m.close();
  }
} finally {
  device.close();
  await sim.quit();
}
console.log(`86-motion-shaped-visits-sim: ${report.join("; ")}`);
console.log("86-motion-shaped-visits-sim: shaped visits fly their shape through the exposure OK.");
