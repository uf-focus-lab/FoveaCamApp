// Tracked tours on the simulated rig of run 26 (support/rig-tracked-tour.ts):
// the fitted cubic eye models, mirror records, a 100 V range and a strip
// segment on a 2 s sine fed at 100 Hz with noise, through JS samples and the
// native IMM brick. Every line-y tour flies whichever phase it starts at,
// with or without a sample yet, and both eyes of a two-visit tour get their
// share. A camera-free rehearsal of the rig run, in the lifted profile. In
// the baseline profile a tour flies the same way or is refused at the call
// with a named fault, never faulted at run time: lines and rings on a
// moving frame ask more than the baseline driver filter follows.
// PROFILE=lifted,baseline, FEED=set|imm, ONLY=<case substring> and
// SECONDS=<per case> choose; DEBUG=1 probes, VERBOSE=1 prints faults.
// virtual
// timeout-s: 600
import assert from "node:assert/strict";
import { type CaseResult, type Feed, type ShapeName, guardFault, med, openRig, p95 } from "./support/rig-tracked-tour.ts";

const PROFILES = (process.env.PROFILE ? process.env.PROFILE.split(",") : ["lifted"]) as ("lifted" | "baseline")[];
const FEEDS = (process.env.FEED ? [process.env.FEED] : ["set", "imm"]) as Feed[];
const ONLY = process.env.ONLY;
const SECONDS = Number(process.env.SECONDS ?? 2.5);
type Row = { name: string; r: CaseResult; fail: string[] };
const rows: Row[] = [];

for (const profile of PROFILES) {
  const rig = await openRig(profile);
  try {
    const cases: [string, ShapeName, Feed, number, boolean, number?][] = [];
    for (const feed of FEEDS) {
      for (const phase of [0, 1.6, 3.1, 4.7])
        cases.push([`${profile}/${feed}/liney/phase${phase}/locked`, "liney", feed, phase, true]);
      for (const phase of [0.8, 4.0])
        cases.push([`${profile}/${feed}/liney/phase${phase}/unlocked`, "liney", feed, phase, false]);
      cases.push([`${profile}/${feed}/point/phase2.2/locked`, "point", feed, 2.2, true]);
      // A ring or a line along the motion swings wider: kept off the range's
      // edge, where its samples would be refused.
      for (const shape of ["ring", "linex"] as const)
        cases.push([`${profile}/${feed}/${shape}/phase2.2/locked`, shape, feed, 2.2, true, 120]);
    }
    for (const [name, shape, feed, phase, locked, amplitudePx] of cases) {
      if (ONLY && !name.includes(ONLY)) continue;
      const r = await rig.run({ shape, feed, phase, locked, amplitudePx, seconds: SECONDS });
      const fail: string[] = [];
      const refusedByName = profile === "baseline" && /^(Range|Slew|Accel|Shape) /.test(r.refusedAtCall ?? "");
      if (r.refusedAtCall && !refusedByName) fail.push(`refused ${r.refusedAtCall}`);
      for (const eye of refusedByName ? [] : (["L", "R"] as const)) {
        // Both eyes fly, and keep flying through the case's second half.
        if (r.okLate[eye] < 4) fail.push(`${eye} starved (${r.okLate[eye]} Ok in the second half)`);
      }
      const share = Math.min(r.ok.L, r.ok.R) / Math.max(1, Math.max(r.ok.L, r.ok.R));
      if (!refusedByName && share < 0.6) fail.push(`unfair L ${r.ok.L} / R ${r.ok.R}`);
      if (r.underruns) fail.push(`${r.underruns} underruns`);
      if (Object.keys(r.faults).some(guardFault)) fail.push(`guarded ${JSON.stringify(r.faults)}`);
      if (r.planFaults) fail.push(`${r.planFaults} plan faults ${JSON.stringify(r.faults)}`);
      rows.push({ name, r, fail });
      console.log(`${fail.length ? "FAIL" : refusedByName ? "refused" : "pass"} ${name.padEnd(38)} Ok L ${r.ok.L} R ${r.ok.R} | age med ${med(r.ageMs).toFixed(1)} p95 ${p95(r.ageMs).toFixed(1)} ms | err med ${med(r.errPx).toFixed(1)} p95 ${p95(r.errPx).toFixed(1)} px | ${JSON.stringify(r.statuses)} ${JSON.stringify(r.faults)} underruns ${r.underruns} restarts ${r.restarts}${fail.length ? ` | ${fail.join("; ")}` : ""}`);
    }
  } finally {
    const worst = rig.worst();
    await rig.close();
    console.log(`${profile}: worst command or mirror ${worst.toFixed(1)} V`);
    assert.ok(worst <= 100, `${profile} stayed in the range`);
  }
}
const failed = rows.filter((x) => x.fail.length);
const refused = rows.filter((x) => !x.fail.length && x.r.refusedAtCall).length;
console.log(`SUMMARY ${rows.length - failed.length - refused}/${rows.length} pass${refused ? `, ${refused} refused at the call` : ""}${failed.length ? `; failing: ${failed.map((x) => x.name).join(", ")}` : ""}`);
assert.equal(failed.length, 0, "every tracked tour flies on both eyes without faults, or is refused at the call by name");
