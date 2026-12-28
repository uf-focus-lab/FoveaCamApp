// timeout-s: 120
// The controller guard clamps instead of refusing, on the simulated rig's
// lifted profile (support/rig-tracked-tour.ts): the controller's records
// hold a tilt limit far below the one the host plans with, so a wide tour
// commands the mirrors past the guard's envelope on every jump. The tour
// keeps flying: no restart, no underrun, Clamp faults reported per lane,
// the envelope peak stays at or below 1, and the exposures the guard
// clamped inside are OffPath with reason "guard".
// virtual
import assert from "node:assert/strict";
import type { ExposureRecord, Visit } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const PULSE_US = 4000;
const SECONDS = Number(process.env.SECONDS ?? 3);
const point = (id: number, x: number, y: number) =>
  ({ id, target: { angles: dirOf({ x, y }) }, dwellUs: PULSE_US, pulseUs: PULSE_US, cameras: ["L", "R"] } as Visit);

const rig = await openRig("lifted", undefined, Number(process.env.TILT ?? 0.03));
const { m, sim, exposures, faults } = rig;
try {
  for (const eye of ["L", "R"]) await sim.ctl(`strobe ${eye} 30 ${PULSE_US - 20} 5`);
  for (const eye of ["L", "R"]) await sim.ctl(`readout ${eye} 0`);
  m.setReadout({ L: 0, R: 0 });
  assert.equal(m.probe().profile, "lifted");
  await m.visits([point(0, 560, 520), point(1, 990, 660)], { repeat: true });
  await sleep(400);
  const p0 = m.probe(), e0 = exposures.length, f0 = faults.length;
  let envelope = 0;
  for (let t = 0; t < SECONDS * 10; t++) {
    await sleep(100);
    envelope = Math.max(envelope, ...m.probe().controller.envelopePeak);
  }
  const p1 = m.probe();
  const got: ExposureRecord[] = exposures.slice(e0).filter((r) => r.origin === "visit");
  const clamps = faults.slice(f0).filter((f) => f.kind === "guardClamped");
  const guarded = got.filter((r) => r.status === "OffPath" && r.reason === "guard");
  const late = got.filter((r) => Number(r.plannedOpenUs) > Number(got[0]?.plannedOpenUs ?? 0) + (SECONDS - 0.5) * 1e6);
  const statuses: Record<string, number> = {};
  for (const r of got) statuses[`${r.status}${r.reason ? `:${r.reason}` : ""}`] = (statuses[`${r.status}${r.reason ? `:${r.reason}` : ""}`] ?? 0) + 1;
  console.log(`105-guard-clamp-sim: ${got.length} exposures ${JSON.stringify(statuses)}, ${p1.clamps - p0.clamps} clamped ticks, ` +
    `${clamps.length} Clamp faults (${clamps.at(-1)?.detail}), envelope peak ${envelope / 1000}, ` +
    `restarts ${p1.restarts - p0.restarts}, underruns ${p1.underruns - p0.underruns}`);
  assert(p1.clamps > p0.clamps && clamps.length > 0, "the guard clamped");
  assert(clamps.every((f) => f.lane === "L" || f.lane === "R") && /ticks clamped · worst [\d.]+ V/.test(clamps[0]!.detail));
  assert(envelope <= 1000, `envelope peak ${envelope}`);
  assert.equal(p1.restarts - p0.restarts, 0, "no restart");
  assert.equal(p1.underruns - p0.underruns, 0, "no underrun");
  assert(guarded.length > 0, "clamped exposures are marked");
  assert(late.length > 0, "the tour keeps flying");
  await m.visits([], { repeat: true });
  await sleep(200);
} finally {
  await rig.close();
}
console.log("105-guard-clamp-sim: passed");
