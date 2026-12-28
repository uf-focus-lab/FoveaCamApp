// A tracked point tour in the baseline profile on the simulated rig of run
// 26 (support/rig-tracked-tour.ts), fed through the native IMM brick for
// half a minute per motion: the 2 s sine and the strip's tri250 triangle.
// The inverted 120 Hz filter ripples the command through each blend onto a
// moved sample, and a fit cut across that ripple used to stop: a Join or
// Accel plan fault with no lane (rig run 21, about one per 40 s), both
// lanes held for the fault's backoff, ~110 ms without exposures. Such a
// segment is fitted again shorter: no plan fault, no underrun.
// SECONDS=<per case>, VERBOSE=1 prints faults.
// virtual
// timeout-s: 600
import assert from "node:assert/strict";
import { type CaseOptions, guardFault, med, openRig, p95 } from "./support/rig-tracked-tour.ts";

const SECONDS = Number(process.env.SECONDS ?? 30);
const cases: [string, Omit<CaseOptions, "feed" | "seconds" | "shape" | "locked">][] = [
  ["sine", { phase: 0 }],
  ["tri250", { motion: "tri", phase: 0 }],
];
const failed: string[] = [];
const rig = await openRig("baseline");
try {
  for (const [name, o] of cases) {
    const r = await rig.run({ ...o, shape: "point", feed: "imm", locked: true, seconds: SECONDS });
    const fail: string[] = [];
    if (r.refusedAtCall) fail.push(`refused ${r.refusedAtCall}`);
    if (r.planFaults) fail.push(`${r.planFaults} plan faults ${JSON.stringify(r.faults)}`);
    if (Object.keys(r.faults).some(guardFault)) fail.push(`guarded ${JSON.stringify(r.faults)}`);
    if (r.underruns) fail.push(`${r.underruns} underruns`);
    for (const eye of ["L", "R"] as const) if (r.okLate[eye] < SECONDS * 20) fail.push(`${eye} starved (${r.okLate[eye]} Ok in the second half)`);
    if (fail.length) failed.push(name);
    console.log(`${fail.length ? "FAIL" : "pass"} ${name.padEnd(8)} Ok L ${r.ok.L} R ${r.ok.R} | age med ${med(r.ageMs).toFixed(1)} p95 ${p95(r.ageMs).toFixed(1)} ms | ${JSON.stringify(r.statuses)} ${JSON.stringify(r.faults)} underruns ${r.underruns} restarts ${r.restarts}${fail.length ? ` | ${fail.join("; ")}` : ""}`);
  }
} finally {
  await rig.close();
}
assert.deepEqual(failed, [], "baseline tracked point tours fly without plan faults");
