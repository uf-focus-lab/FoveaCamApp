// Planner-loop stalls on the simulated rig of run 26 (support/rig-tracked-tour.ts):
// the stream thread sleeps 20, 40 or 60 ms, again and again, while it rests
// on a still target, flies tracked line, ring and point tours, and takes a
// recalibration mid-tour. The queues hold through every stall: no underrun,
// no restart, both eyes keep flying and the samples drawn stay young.
// ONLY=<case substring> and STALLS=<ms,...> choose; VERBOSE=1 prints faults.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { type ShapeName, med, openRig, p95 } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const ONLY = process.env.ONLY;
const STALLS = process.env.STALLS ? process.env.STALLS.split(",").map(Number) : [20, 40, 60];
// Between stalls, ms: the loop catches up and the next stall finds the
// queues at their shallowest.
const EVERY_MS = 230;
// Every service this late outlasts the deepest reserve (150 ms).
const STARVED_MS = 200;
const rows: string[] = [];
const failures: string[] = [];
const rig = await openRig("lifted");
const { m } = rig;
try {
  for (const ms of STALLS) {
    {
      const name = `idle/stall${ms}`;
      if (!ONLY || name.includes(ONLY)) {
        const p0 = m.probe();
        m.__stall(ms, { everyMs: EVERY_MS, times: 6 });
        await sleep(6 * EVERY_MS + 200);
        const p1 = m.probe();
        const underruns = p1.underruns - p0.underruns, restarts = p1.restarts - p0.restarts;
        const fail = [underruns && `${underruns} underruns`, restarts && `${restarts} restarts`].filter(Boolean);
        rows.push(`${fail.length ? "FAIL" : "pass"} ${name.padEnd(24)} underruns ${underruns} restarts ${restarts} reserve ${(p1.planning.reserveUs / 1e3).toFixed(0)} ms`);
        if (fail.length) failures.push(`${name}: ${fail.join(", ")}`);
      }
    }
    for (const shape of ["liney", "ring", "point", "recalibrate"] as const) {
      const name = `${shape}/stall${ms}`;
      if (ONLY && !name.includes(ONLY)) continue;
      const seconds = 2.5;
      const drawn: ShapeName = shape === "recalibrate" ? "liney" : shape;
      // The stalls start once the tour flies; a recalibration lands between
      // two of them.
      const stalls = (async () => {
        await sleep(700);
        m.__stall(ms, { everyMs: EVERY_MS, times: 7 });
        if (shape === "recalibrate") {
          await sleep(EVERY_MS * 2 + 40);
          rig.recalibrate(`stalls-${steadyNowNs()}`);
        }
      })();
      const r = await rig.fly({ shape: drawn, feed: "set", phase: 1.6, locked: true, seconds, amplitudePx: shape === "ring" ? 120 : undefined });
      await stalls;
      const fail: string[] = [];
      if (r.refusedAtCall) fail.push(`refused ${r.refusedAtCall}`);
      if (r.underruns) fail.push(`${r.underruns} underruns`);
      if (r.restarts) fail.push(`${r.restarts} restarts`);
      if (r.planFaults) fail.push(`${r.planFaults} plan faults ${JSON.stringify(r.faults)}`);
      for (const eye of ["L", "R"] as const) if (r.okLate[eye] < 4) fail.push(`${eye} starved (${r.okLate[eye]} Ok in the second half)`);
      // A stall plays on into queues planned before it: the samples drawn
      // age by their feed latency (40 ms), the lead, the stall and the
      // reserve it plays into.
      const { reserveUs, leadUs } = m.probe().planning;
      const reserveMs = reserveUs / 1e3;
      const bound = 40 + leadUs / 1e3 + ms + reserveMs;
      const age = p95(r.ageMs);
      if (!(age <= bound)) fail.push(`age p95 ${age.toFixed(1)} ms over ${bound.toFixed(0)}`);
      rows.push(`${fail.length ? "FAIL" : "pass"} ${name.padEnd(24)} Ok L ${r.ok.L} R ${r.ok.R} | age med ${med(r.ageMs).toFixed(1)} p95 ${age.toFixed(1)} ms | ${JSON.stringify(r.statuses)} ${JSON.stringify(r.faults)} underruns ${r.underruns} restarts ${r.restarts} reserve ${reserveMs.toFixed(0)} ms${fail.length ? ` | ${fail.join("; ")}` : ""}`);
      if (fail.length) failures.push(`${name}: ${fail.join(", ")}`);
    }
  }
  // Stalls past the deepest reserve starve the tour through every restart:
  // it stops with a lead fault instead of looping.
  const name = "liney/starved";
  if (!ONLY || name.includes(ONLY)) {
    const stalls = (async () => {
      await sleep(700);
      m.__stall(STARVED_MS, { everyMs: 0, times: 1_000_000 });
    })();
    const r = await rig.fly({ shape: "liney", feed: "set", phase: 1.6, locked: true, seconds: 4 });
    await stalls;
    m.__stall(0);
    const lead = Object.entries(r.faults).filter(([k]) => k.startsWith("lead/")).reduce((n, [, c]) => n + c, 0);
    const fail: string[] = [];
    if (lead !== 1) fail.push(`${lead} lead faults`);
    // One restart per starved underrun, then one to rest.
    if (r.restarts > 4) fail.push(`${r.restarts} restarts`);
    rows.push(`${fail.length ? "FAIL" : "pass"} ${name.padEnd(24)} ${JSON.stringify(r.faults)} underruns ${r.underruns} restarts ${r.restarts}${fail.length ? ` | ${fail.join("; ")}` : ""}`);
    if (fail.length) failures.push(`${name}: ${fail.join(", ")}`);
  }
} finally {
  const worst = rig.worst();
  await rig.close();
  for (const r of rows) console.log(r);
  assert.ok(worst <= 100, `stayed in the range (${worst.toFixed(1)} V)`);
}
assert.deepEqual(failures, [], "every stall survived");
console.log(`97-motion-stalls-sim: ${rows.length} cases survive planner stalls of ${STALLS.join(", ")} ms.`);
