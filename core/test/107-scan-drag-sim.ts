// A scan dragged across the field while its exposures run, on the simulated
// rig's lifted profile with the rig's calibrated eye models: a 1° 50 Hz
// sawtooth whose centre, size and axis move 30 times a second for a second and
// a half, flown on the turns last found (`keepTurns`) and exposed
// `throughTransfers`.
//
// Every period has its frame, each Ok, during the drag and after it. One scan
// blends into the next in phase: a frame taken meanwhile is off the path asked
// for by no more than the edit moved it, says so in `residualRad`, and once
// the drag has settled the residual is a still scan's. Then the exposures are
// replaced by later ones of the same scan, and the scan by one at 40 Hz that
// carries on from the phase the mirror is at: neither leaves a period without
// its frame. A planner held up during the drag (`stalled`) loses none either,
// nor one handed many edits at once that take long to apply (`burst`).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { steadyNowNs } from "core";
import type { ScanProgram } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const DEG = Math.PI / 180;
const PERIOD_US = 20_000, PULSE_US = 7000;
const EDITS = 45, EDIT_MS = 33;
const EYES = JSON.parse(readFileSync(new URL("./fixtures/mirror-link-rig-eye-models.json", import.meta.url), "utf8"));

const program = (x: number, ampDeg: number, axisDeg: number, keepTurns: boolean, periodUs = PERIOD_US): ScanProgram => ({
  center: { angles: dirOf({ x, y: 590 }) }, fastest: { periodUs }, keepTurns,
  shape: { kind: "raster", rows: 1, rowUs: periodUs - 8000, blankUs: 0, flybackUs: 8000, ampXRad: ampDeg * DEG, ampYRad: 0, axisRad: axisDeg * DEG },
});
const drags: Record<string, (k: number) => [x: number, amp: number, axis: number]> = {
  centre: k => [745 + 40 * k, 1, 90],
  size: k => [745, 1 - 0.3 * k, 90],
  axis: k => [745, 1, 90 + 30 * k],
  stalled: k => [745, 1 - 0.3 * k, 90],
};
/** How long and how often a replan of a wide shape holds the planner, ms. */
const STALL = { ms: 120, everyMs: 300, times: 5 };
/** Edits that reach the planner together, and how long each holds it, ms. */
const BURST = { edits: 12, ms: 30, times: 3 };

const rig = await openRig("lifted", EYES);
const { m, sim } = rig;
try {
  await sim.ctl(`strobe L 30 ${PULSE_US - 20} 5`);
  for (const [name, at] of Object.entries(drags)) {
    const anchorNs = steadyNowNs() + 30_000_000n;
    await m.prepareScan("L", program(...at(0), false));
    const sweep = (await m.scan("L", program(...at(0), false), { phaseAnchorNs: anchorNs })).left!.sweeps[0]!;
    await sleep(300);
    const first = rig.exposures.length;
    const slotNs = anchorNs + BigInt(sweep.startUs + 500) * 1000n + 50n * BigInt(PERIOD_US) * 1000n;
    const request = m.expose({ cameras: ["L"], pulseUs: PULSE_US, atNs: slotNs, everyUs: PERIOD_US, throughTransfers: true });
    await sleep(1000);
    const dragFrom = steadyNowNs();
    if (name === "stalled") m.__stall(STALL.ms, STALL);
    const calls: number[] = [];
    for (let k = 1; k <= EDITS; k++) {
      const t0 = performance.now();
      const p = program(...at(k / EDITS), true);
      await m.prepareScan("L", p);
      const t1 = performance.now();
      await m.scan("L", p, { phaseAnchorNs: anchorNs });
      calls.push(performance.now() - t1);
      await sleep(Math.max(0, EDIT_MS - (performance.now() - t0)));
    }
    const dragTo = steadyNowNs();
    await sleep(600);
    m.cancelExposure(request);
    await sleep(200);
    const records = rig.exposures.slice(first).filter(r => r.requestId === request);
    assert(records.every(r => r.status === "Ok"), JSON.stringify(records.filter(r => r.status !== "Ok").map(r => [r.status, r.reason])));
    const during = records.filter(r => r.triggerNs! > dragFrom && r.triggerNs! < dragTo);
    const after = records.filter(r => r.triggerNs! > dragTo + 100_000_000n);
    const gaps = records.slice(1).map((r, i) => Number(r.triggerNs! - records[i]!.triggerNs!) / 1e3);
    const worst = (rs: typeof records) => Math.max(...rs.map(r => r.left!.residualRad!)) * 1e6;
    console.log(`${name}: ${during.length} frames in the drag, ${after.length} after, longest gap ${Math.max(...gaps).toFixed(0)} us, residual ${worst(during).toFixed(0)} / ${worst(after).toFixed(0)} urad, scan() ${Math.max(...calls).toFixed(1)} ms`);
    assert(Math.max(...gaps) < 1.5 * PERIOD_US, `${name}: a gap of ${Math.max(...gaps)} us`);
    assert(worst(during) > 5 * worst(after) && worst(during) < 1000, `${name}: the drag's residual ${worst(during)} urad`);
    assert(worst(after) < 50, `${name}: the settled residual ${worst(after)} urad`);
    m.follow("L", { angles: { x: 0, y: 0 } });
    await sleep(300);
  }

  let anchorNs = steadyNowNs() + 30_000_000n;
  const fly = async (periodUs: number) => {
    await m.prepareScan("L", program(745, 1, 90, false, periodUs));
    return (await m.scan("L", program(745, 1, 90, false, periodUs), { phaseAnchorNs: anchorNs })).left!.sweeps[0]!.startUs;
  };
  const nextNs = (offsetUs: number, periodUs: number) => {
    const period = BigInt(periodUs) * 1000n, first = anchorNs + BigInt(offsetUs) * 1000n, now = steadyNowNs();
    return first + ((now - first) / period + 1n) * period;
  };
  let startUs = await fly(PERIOD_US);
  await sleep(300);
  const expose = (offsetUs: number, everyUs: number, replaces: number[] = []) =>
    m.expose({ cameras: ["L"], pulseUs: PULSE_US, atNs: nextNs(offsetUs, everyUs), everyUs, throughTransfers: true, replaces });
  let request = expose(startUs + 200, PERIOD_US);
  for (const [name, periodUs, offsetUs] of [["window", PERIOD_US, 1000], ["rate", 25_000, 1000]] as const) {
    const first = rig.exposures.length;
    await sleep(500);
    if (periodUs !== PERIOD_US) {
      await m.prepareScan("L", program(745, 1, 90, false, periodUs));
      const at = steadyNowNs() + 10_000_000n, old = BigInt(PERIOD_US) * 1000n;
      anchorNs = at - ((at - anchorNs) % old) * BigInt(periodUs) / BigInt(PERIOD_US);
      startUs = await fly(periodUs);
    }
    request = expose(startUs + offsetUs, periodUs, [request]);
    await sleep(500);
    const records = rig.exposures.slice(first);
    const gaps = records.slice(1).map((r, i) => Number(r.triggerNs! - records[i]!.triggerNs!) / 1e3);
    const residual = Math.max(...records.map(r => r.left!.residualRad ?? 0)) * 1e6;
    console.log(`${name}: ${records.length} frames ${records.map(r => r.status).filter(s => s !== "Ok")}, gaps ${Math.min(...gaps).toFixed(0)} to ${Math.max(...gaps).toFixed(0)} us, residual ${residual.toFixed(0)} urad`);
    assert(records.every(r => r.status === "Ok"));
    assert(Math.max(...gaps) < 1.5 * periodUs, `${name}: a gap of ${Math.max(...gaps)} us`);
  }

  {
    const edits = Array.from({ length: BURST.edits }, (_, i) => program(745, 1 - 0.01 * i, 90, true, 25_000));
    for (const p of edits) await m.prepareScan("L", p);
    const first = rig.exposures.length;
    for (let k = 0; k < BURST.times; k++) {
      m.__stall(BURST.ms, { times: BURST.edits });
      for (const p of edits) await m.scan("L", p, { phaseAnchorNs: anchorNs });
      await sleep(800);
    }
    const records = rig.exposures.slice(first).filter(r => r.requestId === request);
    assert(records.every(r => r.status === "Ok"), `burst: ${JSON.stringify(records.filter(r => r.status !== "Ok").map(r => [r.status, r.reason]))}`);
    const gaps = records.slice(1).map((r, i) => Number(r.triggerNs! - records[i]!.triggerNs!) / 1e3);
    console.log(`burst: ${records.length} frames, longest gap ${Math.max(...gaps).toFixed(0)} us`);
    assert(Math.max(...gaps) < 1.5 * 25_000, `burst: a gap of ${Math.max(...gaps)} us`);
  }
} finally {
  await rig.close();
}
console.log("107-scan-drag-sim: every period of a dragged scan has its frame OK.");
