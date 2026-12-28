// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the firmware simulator, on the baseline profile under identity
// eye models, uncompensated and under mirror records: the Mirror Dynamics pattern's
// requests. Held probes and moving visits (one sinusoid across the dot for
// part of a period, and over whole periods) come back Ok.
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Device } from "core/Controller";
import { type ExposureRecord, type MirrorRecord, type MotionFault, open } from "core/Motion";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`93-motion-pattern-sweeps-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const EYES = ["L", "R"] as const;
const AIM = { L: { x: 27.23, y: 14.97 }, R: { x: -3.47, y: 14.22 } };
const LED_HZ = 1000;
const PERIOD_US = Math.round((1e6 * Math.round(LED_HZ / 55.6)) / LED_HZ);
const EXPOSURE_US = Math.round((0.86 * PERIOD_US) / Math.PI);
const AMPLITUDE_V = 7;
const READOUT_US = 9000;
const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = (hz: number, q: number) => ({
  resonanceHz: bounds(hz, 0.02),
  q: bounds(q, 0.25),
  gainRadPerVolt: bounds(1 / 1100, 0.1),
  delayUs: { value: 25, min: 0, max: 200 },
  tiltLimitRad: 0.2,
});
const recordOf = (x: [number, number], y: [number, number]): MirrorRecord => ({
  x: axis(...x),
  y: axis(...y),
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 },
  voltageLimit: 170,
  slewVoltsPerMs: 8,
});
const RECORDS: [MirrorRecord, MirrorRecord] = [recordOf([316.86, 29.87], [316.87, 28.04]), recordOf([328.52, 29.91], [326.92, 28.58])];

const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
const device = new Device(await sim.pty());
const report: string[] = [];
try {
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  const granted = await device.enable({ profile: "baseline" });
  const m = open(device);
  m.setProfile(granted.profile);
  const faults: MotionFault[] = [];
  const records: ExposureRecord[] = [];
  m.onFault((f) => faults.push(f));
  m.onExposure((r) => records.push(r));
  try {
    m.setReadout({ L: READOUT_US, R: READOUT_US });
    for (const e of EYES) m.follow(e, { volts: AIM[e] });
    await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
    await sleep(300);

    const centre = { L: AIM.L.x - AMPLITUDE_V, R: AIM.R.x };
    const shape = { kind: "ring", periodUs: PERIOD_US, ampRad: AMPLITUDE_V, ratio: 0, axisRad: 0 } as const;
    // Each role flies alone, the strobes as long as its pulse.
    const roles = ["held", "smear", "swing"] as const;
    for (const [name, mirror] of [["uncompensated", undefined], ["records", { records: RECORDS }]] as const)
    for (const role of roles) {
      if (role === "held") {
        m.setCalibration({ id: name, eyeModels: ["identity", "identity"], ...(mirror ? { mirror } : {}) });
        for (const e of EYES) m.follow(e, { volts: AIM[e] });
        await sleep(300);
      }
      // The calibration sent again right before the visits: no window opens
      // before its lane has landed.
      m.setCalibration({ id: name, eyeModels: ["identity", "identity"], ...(mirror ? { mirror } : {}) });
      const pulseUs = role === "held" ? 2000 : role === "smear" ? EXPOSURE_US : 4 * PERIOD_US;
      for (const e of EYES) await sim.ctl(`strobe ${e} 30 ${pulseUs} 5`);
      const originNs = process.hrtime.bigint();
      const openNs = originNs + BigInt(Math.round((0.75 * PERIOD_US - EXPOSURE_US / 2) * 1000));
      const visits = EYES.map((eye, id) => {
        const target = { volts: { x: centre[eye], y: AIM[eye].y } };
        const visit =
          role === "held" ? { target: { volts: AIM[eye] }, dwellUs: pulseUs }
          : role === "smear" ? { target, dwellUs: pulseUs, phaseAnchorNs: originNs, codePeriodUs: PERIOD_US, codeAnchorNs: openNs, shape }
          : { target, dwellUs: pulseUs, phaseAnchorNs: originNs, shape };
        return { id, eye, cameras: [eye], settleUs: READOUT_US, ...visit };
      });
      const from = records.length;
      await m.visits(visits, { repeat: true });
      await sleep(1500);
      await m.visits([]);
      await sleep(300);
      const counts: Record<string, Record<string, number>> = { L: {}, R: {} };
      const reasons = new Map<string, string>();
      for (const r of records.slice(from)) {
        if (r.visitId == null) continue;
        const eye = EYES[r.visitId];
        counts[eye][r.status] = (counts[eye][r.status] ?? 0) + 1;
        if (r.status !== "Ok" && r.reason) reasons.set(`${eye} ${r.status}`, r.reason);
      }
      report.push(`${name} ${role}: ${JSON.stringify(counts)} ${[...reasons].map(([k, v]) => `${k}: ${v}`).join("; ")}`);
      console.log(report.at(-1));
      for (const e of EYES) {
        const total = Object.values(counts[e]).reduce((a, b) => a + b, 0);
        assert.ok(total > 2 && counts[e].Ok === total, `${name} ${role} ${e}: ${JSON.stringify(counts[e])} ${[...reasons.values()].join("; ")}`);
      }
    }
    assert.deepEqual(faults.map((f) => `${f.source}/${f.kind}`), []);
  } finally {
    m.close();
  }
  await device.disable();
} finally {
  device.close();
  await sim.quit();
}
console.log("93-motion-pattern-sweeps-sim: the pattern's held and moving visits come back Ok on the baseline profile OK.");
