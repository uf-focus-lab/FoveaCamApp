// Tracked tours at the range's edge on the simulated rig of run 26
// (support/rig-tracked-tour.ts): the strip segment on a triangle at 1280 px/s
// (the strip's tri250, about 380 V/s on L) and on the 2 s sine, ±195 px, so
// that lines along the strip and rings reach the 100 V range at the ends.
// A track too fast to follow lags it from the start; a sample whose shape
// would leave the range is moved inward (probe trackShifts). Nothing
// faults: no plan fault, no lane faulted, the command stays a stop's room
// (2 V) inside the range, every eye keeps flying and the bound sample's age
// stays bounded.
// A line along the strip is moved inward no farther than the range forces:
// on L its centre goes out to 915 px of the wide camera (the line's 59 px
// half-length, its turn and brake past the row's end and the 2 V stop room
// to 98 V), so at the sine's 963 px end the line flies up to 48 px short.
// Each record of a moved sample carries the shift (track.shiftRad): on the
// sine, where the measured sample matches the segment, the centre drawn
// plus the shift is the segment's centre.
// The ages are of the sample each window was drawn on: one that would land a
// visit late waits for the next, so a target this fast is a window staler.
// The IMM feed's line on the sine is flown in virtual time only
// (test/virtual, 98/imm-sine-linex): the age of its samples decides it.
// FEED=set|imm, ONLY=<case substring>, SECONDS=<per case>; DEBUG=1 probes,
// VERBOSE=1 prints faults.
import assert from "node:assert/strict";
import { CAP_V, type CaseOptions, type Feed, guardFault, med, openRig, p95 } from "./support/rig-tracked-tour.ts";

const FEEDS = (process.env.FEED ? [process.env.FEED] : ["imm", "set"]) as Feed[];
const ONLY = process.env.ONLY;
const SECONDS = Number(process.env.SECONDS ?? 4);
// The bound sample is at most this old (median, p95).
const AGE_MED_MS = 60, AGE_P95_MS = 80;
// The farthest centre the range lets a line along the strip take on L, px,
// and how far the drawn centre plus its shift may miss the segment.
const LINE_EDGE_PX = 913, SHIFTED_MISS_PX = 5;

const rig = await openRig("lifted");
const failed: string[] = [];
try {
  const cases: [string, Omit<CaseOptions, "feed" | "seconds">][] = [];
  for (const phase of [0, Math.PI / 2, Math.PI])
    cases.push([`tri250/liney/phase${phase.toFixed(1)}`, { shape: "liney", motion: "tri", phase, locked: true }]);
  cases.push(["tri250/point/phase0.0", { shape: "point", motion: "tri", phase: 0, locked: true }]);
  for (const shape of ["linex", "ring"] as const) {
    cases.push([`sine/${shape}/phase2.2`, { shape, phase: 2.2, locked: true }]);
    cases.push([`tri250/${shape}/phase0.0`, { shape, motion: "tri", phase: 0, locked: true }]);
  }
  for (const feed of FEEDS)
    for (const [label, o] of cases) {
      const name = `${feed}/${label}`;
      if (name === "imm/sine/linex/phase2.2") continue;
      if (ONLY && !name.includes(ONLY)) continue;
      const r = await rig.run({ ...o, feed, seconds: SECONDS });
      const fail: string[] = [];
      if (r.refusedAtCall) fail.push(`refused ${r.refusedAtCall}`);
      for (const eye of ["L", "R"] as const)
        if (r.okLate[eye] < 4) fail.push(`${eye} starved (${r.okLate[eye]} Ok in the second half)`);
      if (r.planFaults) fail.push(`${r.planFaults} plan faults ${JSON.stringify(r.faults)}`);
      if (Object.keys(r.faults).some(guardFault)) fail.push(`guarded ${JSON.stringify(r.faults)}`);
      if (r.faultedProbes) fail.push(`faulted in ${r.faultedProbes} probes`);
      if (r.underruns) fail.push(`${r.underruns} underruns`);
      if (r.peakV > CAP_V) fail.push(`peak ${r.peakV.toFixed(2)} V`);
      if (med(r.ageMs) > AGE_MED_MS || p95(r.ageMs) > AGE_P95_MS) fail.push(`age ${med(r.ageMs).toFixed(0)}/${p95(r.ageMs).toFixed(0)} ms`);
      if (o.shape === "linex") {
        const L = r.aims.filter((a) => a.eye === "L");
        const shifted = r.aims.filter((a) => a.shiftPx != null);
        const farthest = Math.max(...L.map((a) => a.drawnPx));
        if (!shifted.length) fail.push("no record carries a shift");
        if (shifted.some((a) => a.shiftPx! <= 0)) fail.push("a shift points inward");
        if (farthest < LINE_EDGE_PX) fail.push(`moved too far in: centre at most ${farthest.toFixed(1)} px`);
        const miss = med(shifted.map((a) => Math.abs(a.truePx - a.drawnPx - a.shiftPx!)));
        if (o.motion !== "tri" && miss > SHIFTED_MISS_PX) fail.push(`shifted centres miss by ${miss.toFixed(1)} px`);
      }
      if (fail.length) failed.push(name);
      console.log(`${fail.length ? "FAIL" : "pass"} ${name.padEnd(30)} Ok L ${r.ok.L} R ${r.ok.R} skipped ${r.skipped} | age med ${med(r.ageMs).toFixed(1)} p95 ${p95(r.ageMs).toFixed(1)} ms | err med ${med(r.errPx).toFixed(1)} p95 ${p95(r.errPx).toFixed(1)} px | peak ${r.peakV.toFixed(2)} V | ${JSON.stringify(r.statuses)} ${JSON.stringify(r.faults)} faulted ${r.faultedProbes} shifted ${r.shifts} records ${r.aims.filter((a) => a.shiftPx != null).length} edge ${Math.max(...r.aims.filter((a) => a.eye === "L").map((a) => a.drawnPx)).toFixed(1)} px behind ${r.simBehind.worst.toFixed(1)}/${r.simBehind.mean.toFixed(2)} ms reserve ${(r.planning.reserveUs / 1000).toFixed(0)} reply ${(r.planning.replyUs / 1000).toFixed(0)} ms${fail.length ? ` | ${fail.join("; ")}` : ""}`);
    }
} finally {
  const worst = rig.worst();
  await rig.close();
  console.log(`worst command or mirror ${worst.toFixed(1)} V`);
}
assert.deepEqual(failed, [], "tracked tours at the range's edge fly without faults");
