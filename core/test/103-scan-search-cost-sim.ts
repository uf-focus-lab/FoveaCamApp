// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// timeout-s: 120
// What finding a MirrorLink scan costs the machine, by the wall clock: the turns
// of rings, sawtooths and snakes from 0.4° to 2° are found within 1.5 s, both
// eyes at once and off this thread, and scan() then returns within 100 ms. At
// 50 Hz a growing sawtooth's residual grows and its reach falls. How the scans
// fly is test/motion-virtual's 103/*.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { steadyNowNs } from "core";
import type { ScanProgram, ScanTiming } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";

const OWNER = JSON.parse(readFileSync(new URL("./fixtures/mirror-link-owner-scan.json", import.meta.url), "utf8"));
const RIG_EYES = JSON.parse(readFileSync(new URL("./fixtures/mirror-link-rig-eye-models.json", import.meta.url), "utf8"));
const DEG = Math.PI / 180, SAW_FLYBACK_US = 8000;
const PREPARE_MS = 1500, SCAN_CALL_MS = 100;
const EYES = ["L", "R"] as const;
const center = { angles: dirOf({ x: 765, y: 590 }) };
const axisRad = OWNER.scan_axis_deg * DEG;

const ring = (hz: number, amp: number): ScanProgram =>
  ({ center, shape: { kind: "ring", periodUs: Math.round(1e6 / hz), ampRad: amp * DEG, ratio: OWNER.scan_ratio, axisRad } });
const sawtooth = (hz: number, amp: number): ScanProgram => {
  const periodUs = Math.round(1e6 / hz);
  return { center, fastest: { periodUs }, shape: { kind: "raster", rows: 1, rowUs: periodUs - SAW_FLYBACK_US, blankUs: 0, flybackUs: SAW_FLYBACK_US, ampXRad: amp * DEG, ampYRad: 0, axisRad } };
};
const snake = (ampX: number, ampY: number): ScanProgram => ({
  center, fastest: { periodUs: OWNER.zigzag_rows * (OWNER.zigzag_row_duration_us + OWNER.zigzag_row_blank_us) + OWNER.zigzag_flyback_blank_us },
  shape: { kind: "snake", rows: OWNER.zigzag_rows, rowUs: OWNER.zigzag_row_duration_us, blankUs: OWNER.zigzag_row_blank_us, flybackUs: OWNER.zigzag_flyback_blank_us, ampXRad: ampX * DEG, ampYRad: ampY * DEG },
});
const programs = new Map<string, ScanProgram>([
  ...[50, 20].flatMap((hz) => [0.4, 1, 2].map((amp) => [`ring ${hz} Hz ${amp}°`, ring(hz, amp)] as const)),
  ...[0.4, 1, 1.22, 1.5, 2].map((amp) => [`sawtooth 50 Hz ${amp}°`, sawtooth(50, amp)] as const),
  ...[0.4, 1, 2].map((amp) => [`sawtooth 20 Hz ${amp}°`, sawtooth(20, amp)] as const),
  ["snake as saved", snake(OWNER.zigzag_amp_x, OWNER.zigzag_amp_y)],
  ["snake 2° × 2°", snake(2, 2)],
]);

const failures: string[] = [];
const saws: Record<"L" | "R", ScanTiming[]> = { L: [], R: [] };
const rig = await openRig("lifted", RIG_EYES);
try {
  for (const [name, program] of programs) {
    const from = performance.now();
    await Promise.all(EYES.map((eye) => rig.m.prepareScan(eye, program)));
    const prepareMs = performance.now() - from;
    if (prepareMs > PREPARE_MS) failures.push(`${name}: the turns took ${prepareMs.toFixed(0)} ms`);
    const phaseAnchorNs = steadyNowNs() + 30_000_000n;
    const calls: number[] = [];
    for (const eye of EYES) {
      const t0 = performance.now();
      const timing = (await rig.m.scan(eye, program, { phaseAnchorNs }))[eye === "L" ? "left" : "right"]!;
      calls.push(performance.now() - t0);
      if (!name.startsWith("sawtooth 50")) continue;
      const smaller = saws[eye].at(-1);
      if (smaller && !(timing.residualD >= smaller.residualD - 0.5 && timing.reach <= smaller.reach))
        failures.push(`${name} ${eye}: residual ${timing.residualD.toFixed(1)} d at reach ${timing.reach} after ${smaller.residualD.toFixed(1)} d at ${smaller.reach}`);
      saws[eye].push(timing);
    }
    if (Math.max(...calls) > SCAN_CALL_MS) failures.push(`${name}: scan() took ${Math.max(...calls).toFixed(0)} ms`);
    console.log(`${name}: turns ${prepareMs.toFixed(0)} ms, scan() ${calls.map((ms) => ms.toFixed(1)).join(" / ")} ms`);
  }
} finally {
  await rig.close();
}
assert.deepEqual(failures, []);
console.log("103-scan-search-cost-sim: a scan's turns are found in time OK.");
