// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// timeout-s: 300
// The Multi Tracking app's strip visits on the simulated rig of run 26: stereo
// one-row sweeps on a 50 Hz code clock, two targets and one alone. Every visit
// to a target opens its window at the same phase of the sweep, so the mirror is
// at the same place at each open and at each close, and the interval between
// visits is constant.
// SECONDS=<per case>.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import type { ExposureRecord, Visit } from "core/Motion";
import { openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const DEG = Math.PI / 180;
const CODE_US = 20_000, READOUT_US = 9000, STRIP_FLYBACK_US = 8000;
const TOLERANCE_D = 3, VISITS = 100;
const SECONDS = Number(process.env.SECONDS ?? 20);
const TARGETS = [
  { at: { x: -0.0638, y: 0.0187 }, ampDeg: 1.0 },
  { at: { x: 0.0213, y: 0.02 }, ampDeg: 1.02 },
];

const rig = await openRig("lifted");
const { m, sim } = rig;
const failures: string[] = [];
/** The modelled mirror of one eye at `us`, between its samples. */
// The path covers the strobe, which falls a little before the release: past
// its last sample it carries on at the last rate.
function mirrorAt({ mirror }: NonNullable<ExposureRecord["left"]>, us: bigint) {
  const after = mirror.findIndex((p) => p.tUs > us);
  const next = after < 0 ? mirror.length - 1 : Math.max(1, after), a = mirror[next - 1], b = mirror[next];
  const f = Number(us - a.tUs) / Number(b.tUs - a.tUs);
  return { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y) };
}
const spread = (a: number[]) => Math.max(...a) - Math.min(...a);
try {
  for (const eye of ["L", "R"]) await sim.ctl(`strobe ${eye} 30 ${CODE_US - 20} 5`);
  m.setReadout({ L: READOUT_US, R: READOUT_US });
  for (const targets of [TARGETS, TARGETS.slice(0, 1)]) {
    // The app's origin is any instant: here a third of a code period off.
    const originNs = steadyNowNs() + 6_667_000n;
    const visits = targets.map(({ at, ampDeg }, id): Visit => ({
      id, eye: "both", cameras: ["L", "R"], target: { angles: at }, dwellUs: CODE_US, fastest: true,
      shape: { kind: "raster", rows: 1, rowUs: CODE_US, blankUs: 0, flybackUs: STRIP_FLYBACK_US, ampXRad: ampDeg * DEG, ampYRad: 0, axisRad: 90 * DEG },
      phaseAnchorNs: originNs, codePeriodUs: CODE_US, codeAnchorNs: originNs, deadlineUs: CODE_US,
    }));
    const from = rig.exposures.length, faulted = rig.faults.length;
    await m.visits(visits, { repeat: true });
    await sleep(SECONDS * 1000);
    const records = rig.exposures.slice(from).filter((r) => r.origin === "visit");
    m.halt();
    await sleep(500);
    for (const { id } of visits) {
      const name = `${targets.length} target${targets.length > 1 ? "s" : ""}, ${id}`;
      // The tour's first round enters from rest.
      const own = records.filter((r) => r.visitId === id).slice(2);
      const fail: string[] = [];
      if (own.length < VISITS) fail.push(`${own.length} visits`);
      const ok = own.filter((r) => r.status === "Ok");
      // A simulator held up by its host may take a trigger late.
      if (ok.length < 0.98 * own.length) fail.push(`${ok.length} of ${own.length} Ok`);
      const opens = own.map((r) => Number(r.plannedOpenUs)).sort((a, b) => a - b);
      const intervals = opens.slice(1).map((t, i) => t - opens[i]);
      const rows = [`${own.length} visits, every ${Math.min(...intervals)}–${Math.max(...intervals)} µs, jump ${[...new Set(own.map((r) => `${r.jumpUs}/${r.jumpBound}`))]}`];
      if (spread(intervals) > 1) fail.push(`interval ${Math.min(...intervals)}–${Math.max(...intervals)} µs`);
      for (const eye of ["left", "right"] as const) {
        const windows = ok.filter((r) => r[eye]?.mirror.length);
        const ends = windows.map((r) => ({ open: mirrorAt(r[eye]!, r.triggerUs!), close: mirrorAt(r[eye]!, r.releaseUs!) }));
        if (ends.length < ok.length) fail.push(`${eye} ${ends.length} modelled windows`);
        if (!ends.length) continue;
        for (const [end, points] of [["open", ends.map((e) => e.open)], ["close", ends.map((e) => e.close)]] as const) {
          const x = spread(points.map((p) => p.x)), y = spread(points.map((p) => p.y));
          rows.push(`${eye} ${end} ±${(x / 2).toFixed(1)}, ±${(y / 2).toFixed(1)} d`);
          if (Math.max(x, y) / 2 > TOLERANCE_D) fail.push(`${eye} ${end} spreads ±${(Math.max(x, y) / 2).toFixed(1)} d`);
        }
        const sweep = ends.map((e) => Math.abs(e.close.y - e.open.y));
        rows.push(`${eye} sweep ${Math.min(...sweep).toFixed(0)}–${Math.max(...sweep).toFixed(0)} d`);
      }
      if (fail.length) failures.push(`${name}: ${fail.join("; ")}`);
      console.log(`${fail.length ? "FAIL" : "pass"} ${name}: ${rows.join(" | ")}`);
    }
    const planner = rig.faults.slice(faulted).filter((f) => f.source === "planner" || f.kind === "refused" || f.kind === "underrun");
    if (planner.length) failures.push(`${targets.length} targets: ${planner.map((f) => `${f.kind} ${f.detail}`)}`);
  }
} finally {
  await rig.close();
}
assert.deepEqual(failures, [], "a strip visit opens at one phase of its sweep");
console.log("106-motion-visit-phase-sim: strip visits repeat OK.");
