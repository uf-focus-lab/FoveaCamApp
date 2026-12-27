// A target's strip edited while a two-strip tour runs, on the simulated rig's
// lifted profile: its size changes 25 times a second for four seconds, then
// rests; then the list loses a target and gets it back.
//
// The tour goes on with each list behind the visits it has planned: every
// visit opens Ok, no two are farther apart than in the tour left alone, and a
// new size is flown within half a second of its edit.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import type { Visit } from "core/Motion";
import { openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const DEG = Math.PI / 180;
const CODE_US = 20_000, READOUT_US = 9000;
const EDITS = 100, REST_MS = 1500, EDIT_MS = 40, FLOWN_WITHIN_MS = 500;

const rig = await openRig("lifted");
const { m, sim } = rig;
try {
  for (const eye of ["L", "R"]) await sim.ctl(`strobe ${eye} 30 ${CODE_US - 20} 5`);
  m.setReadout({ L: READOUT_US, R: READOUT_US });
  const originNs = steadyNowNs() + 6_667_000n;
  let id = 0;
  const strip = (at: { x: number; y: number }, ampDeg: number): Visit => ({
    id: id++, eye: "both", cameras: ["L", "R"], target: { angles: at }, dwellUs: CODE_US, fastest: true,
    shape: { kind: "raster", rows: 1, rowUs: CODE_US, blankUs: 0, flybackUs: 8000, ampXRad: ampDeg * DEG, ampYRad: 0, axisRad: 90 * DEG },
    phaseAnchorNs: originNs, codePeriodUs: CODE_US, codeAnchorNs: originNs, deadlineUs: CODE_US,
  });
  const A = { x: -0.0638, y: 0.0187 }, B = { x: 0.0213, y: 0.02 };
  const send = async (visits: Visit[]) => {
    await m.prepareVisits(visits, { repeat: true });
    await m.visits(visits, { repeat: true });
    return visits[0].id!;
  };
  const during = async (work: () => Promise<unknown>) => {
    const from = rig.exposures.length;
    await work();
    const records = rig.exposures.slice(from).filter(r => r.origin === "visit").sort((a, b) => Number(a.plannedOpenUs - b.plannedOpenUs));
    const gaps = records.slice(1).map((r, i) => Number(r.plannedOpenUs - records[i].plannedOpenUs) / 1000);
    return { records, longest: Math.max(...gaps), perS: 1000 * gaps.length / gaps.reduce((a, b) => a + b, 0) };
  };
  await send([strip(A, 1), strip(B, 1)]);
  await sleep(1500);
  const still = await during(() => sleep(2000));
  const sent = new Map<number, bigint>();
  const edited = await during(async () => {
    for (let k = 1; k <= EDITS; k++) {
      const t0 = performance.now();
      const first = await send([strip(A, 0.6 + 0.4 * Math.abs(1 - 2 * k / EDITS)), strip(B, 1)]);
      sent.set(first, steadyNowNs());
      await sleep(Math.max(0, EDIT_MS - (performance.now() - t0)));
    }
    await sleep(REST_MS);
  });
  const relisted = await during(async () => {
    await send([strip(B, 1)]);
    await sleep(1000);
    await send([strip(A, 1), strip(B, 1)]);
    await sleep(1000);
  });
  const waits = [...sent].flatMap(([visit, atNs]) => {
    const flown = edited.records.find(r => r.visitId === visit);
    return flown ? [Number(flown.triggerNs! - atNs) / 1e6] : [];
  });
  for (const [name, d] of Object.entries({ still, edited, relisted }))
    console.log(`${name}: ${d.records.length} visits, ${d.perS.toFixed(1)}/s, longest gap ${d.longest.toFixed(1)} ms, ${d.records.filter(r => r.status !== "Ok").map(r => `${r.status} ${r.reason}`)}`);
  console.log(`${waits.length} sizes flown, ${Math.min(...waits).toFixed(0)}–${Math.max(...waits).toFixed(0)} ms after their edits; faults ${rig.faults.map(f => `${f.kind} ${f.detail}`)}`);
  for (const d of [edited, relisted]) assert(d.records.every(r => r.status === "Ok"));
  assert(edited.longest < still.longest + 0.1, `a gap of ${edited.longest} ms, ${still.longest} ms in the tour left alone`);
  assert(waits.length > 8 && Math.max(...waits) < FLOWN_WITHIN_MS);
  assert.deepEqual(rig.faults.filter(f => f.source === "planner" || f.kind === "refused" || f.kind === "underrun"), []);
} finally {
  await rig.close();
}
console.log("108-tour-edit-sim: an edited tour keeps its visits and their times.");
