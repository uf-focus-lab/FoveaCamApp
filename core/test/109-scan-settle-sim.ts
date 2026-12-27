// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// MirrorLink's live edits against the firmware simulator with the rig's eye
// models: a 50 Hz sawtooth per eye is edited 30 times a second on the turns it
// has, then takes its own turns and window while new repeating exposures
// replace the old, each window where its sweep is now. From the first exposure
// to the last no period goes without one, and none is reported that was not
// taken.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { steadyNowNs } from "core";
import type { ScanProgram, ScanTiming } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const EYES = ["L", "R"] as const, DEG = Math.PI / 180, PERIOD_US = 20_000, READOUT_US = 9000;
const EDITS = 20, SHRINK_DEG = 0.3, SLACK_US = 1000;
const rig = await openRig("lifted", JSON.parse(readFileSync(new URL("./fixtures/mirror-link-rig-eye-models.json", import.meta.url), "utf8")));
const { m, sim } = rig;
const scan = (ampDeg: number, keepTurns: boolean): ScanProgram => ({
  center: { angles: dirOf({ x: 745, y: 590 }) }, fastest: { periodUs: PERIOD_US }, keepTurns,
  shape: { kind: "raster", rows: 1, rowUs: PERIOD_US - 8000, blankUs: 0, flybackUs: 8000, ampXRad: ampDeg * DEG, ampYRad: 0, axisRad: 90 * DEG },
} as ScanProgram);
try {
  m.setReadout({ L: READOUT_US, R: READOUT_US });
  for (const ampDeg of [1, 1.22, 1.5, 1.5]) {
    const from = rig.exposures.length;
    const requests = new Map<string, number>();
    const fly = async (amp: number, keepTurns: boolean, anchorNs = 0n) => {
      const program = scan(amp, keepTurns);
      await Promise.all(EYES.map(eye => m.prepareScan(eye, program)));
      const phaseAnchorNs = anchorNs || steadyNowNs() + 30_000_000n;
      for (const eye of EYES) {
        const timing: ScanTiming = (await m.scan(eye, program, { phaseAnchorNs }))[eye === "L" ? "left" : "right"]!;
        if (keepTurns) continue;
        const { startUs, lengthUs } = timing.sweeps[0], old = requests.get(eye);
        const pulseUs = Math.min(lengthUs, PERIOD_US - READOUT_US - SLACK_US), period = BigInt(PERIOD_US) * 1000n;
        const first = phaseAnchorNs + BigInt(Math.round(startUs)) * 1000n, now = steadyNowNs();
        const atNs = first + (now > first ? (now - first + period - 1n) / period * period : 0n);
        if (old === undefined) await sim.ctl(`strobe ${eye} 30 ${Math.round(pulseUs) - 20} 5`);
        requests.set(eye, m.expose({ cameras: [eye], pulseUs, atNs, everyUs: PERIOD_US, throughTransfers: true, ...(old !== undefined && { replaces: [old] }) }));
      }
      return phaseAnchorNs;
    };
    const anchorNs = await fly(ampDeg, false);
    await sleep(700);
    for (let k = 1; k <= EDITS; k++) { await fly(ampDeg - SHRINK_DEG * k / EDITS, true, anchorNs); await sleep(33); }
    await sleep(270);
    await fly(ampDeg - SHRINK_DEG, false, anchorNs);
    await sleep(500);
    const records = rig.exposures.slice(from);
    for (const eye of EYES) {
      const opens = records.filter(r => r.cameras.includes(eye)).map(r => Number(r.plannedOpenUs)).sort((a, b) => a - b);
      const gaps = opens.slice(1).map((t, i) => t - opens[i]);
      console.log(`${ampDeg}° ${eye}: ${opens.length} exposures, ${Math.min(...gaps)}–${Math.max(...gaps)} µs apart`);
      assert(gaps.every(gap => Math.abs(gap - PERIOD_US) < PERIOD_US / 2), `${ampDeg}° ${eye}: gaps ${gaps}`);
    }
    assert.deepEqual(records.filter(r => !["Ok", "Short"].includes(r.status)).map(r => `${r.status} ${r.reason}`), []);
    for (const eye of EYES) { m.cancelExposure(requests.get(eye)!); m.follow(eye, { angles: { x: 0, y: 0 } }); }
    await sleep(300);
  }
  assert.deepEqual(rig.faults.filter(f => f.source === "planner" || f.kind === "refused" || f.kind === "underrun"), []);
} finally {
  await rig.close();
}
console.log("109-scan-settle-sim: the settled scan's exposures follow on from the edited one's.");
