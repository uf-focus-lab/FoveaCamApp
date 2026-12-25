// timeout-s: 300
// The Multi Tracking tour's gap rule on the simulated rig's lifted profile
// (support/rig-tracked-tour.ts): a two- and a five-point tour of static
// targets, cameras free-running (no readout), at quality 1, 0.5, 0.25 and 0,
// and a manual gap of half the mean auto one. Each window opens q times its
// hop's auto gap after the one before closes, so the planned loop is
// Σexposure + q·Σauto gap (at q 0, 1/Σexposure); the manual half loops as
// q 0.5 does. Distortion grows as q falls; no underrun, restart or fault,
// and every window is flown (Ok, or OffPath where the mirror leaves its plan).
// Rates come from the records' planned opens, not the wall clock.
// ONLY=<tour>, SECONDS=<per setting>.
import assert from "node:assert/strict";
import type { ExposureRecord, Visit, VisitsOptions } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const DEG = Math.PI / 180;
const SECONDS = Number(process.env.SECONDS ?? 2);
const ONLY = process.env.ONLY;
const PULSE_US = 8000;

const point = (id: number, x: number, y: number) =>
  ({ id, target: { angles: dirOf({ x, y }) }, dwellUs: PULSE_US, pulseUs: PULSE_US, cameras: ["L", "R"] } as Visit);
const TOURS: { name: string; visits: Visit[] }[] = [
  { name: "2-point", visits: [point(0, 640, 590), point(1, 890, 590)] },
  { name: "5-point", visits: [0, 1, 2, 3, 4].map((i) => point(i, 560 + 100 * i, 520 + 140 * (i % 2))) },
];

type Row = {
  tour: string; setting: string; gapUs: number; loopHz: number; refHz: number;
  strayDeg: number; bounds: string; statuses: string; all: number;
};
const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1] ?? NaN;

const rig = await openRig("lifted");
const { m, sim, exposures, faults } = rig;
for (const eye of ["L", "R"]) await sim.ctl(`strobe ${eye} 30 ${PULSE_US - 20} 5`);
for (const eye of ["L", "R"]) await sim.ctl(`readout ${eye} 0`);
m.setReadout({ L: 0, R: 0 });
const rows: Row[] = [];
const failures: string[] = [];
try {
  for (const tour of TOURS) {
    if (ONLY && !tour.name.includes(ONLY)) continue;
    const n = tour.visits.length;
    const fly = async (setting: string, options: VisitsOptions, autoGaps?: number[], q = 1) => {
      await m.visits(tour.visits, { repeat: true, ...options });
      await sleep(400);
      const p0 = m.probe(), e0 = exposures.length, f0 = faults.length;
      await sleep(SECONDS * 1000);
      const p1 = m.probe();
      const got: ExposureRecord[] = exposures.slice(e0).filter((r) => r.origin === "visit");
      const opens = got.filter((r) => r.visitId === 0).map((r) => Number(r.plannedOpenUs));
      const loopUs = median(opens.slice(1).map((t, i) => t - opens[i]!));
      const gaps = tour.visits.map((v) => median(got.filter((r) => r.visitId === v.id).map((r) => r.jumpUs ?? NaN)));
      const planned = n * PULSE_US + (options.jumpUs ? n * options.jumpUs : q * (autoGaps ?? gaps).reduce((s, g) => s + g, 0));
      const count = (key: (r: ExposureRecord) => string | null) => {
        const c: Record<string, number> = {};
        for (const r of got) { const k = key(r); if (k) c[k] = (c[k] ?? 0) + 1; }
        return Object.entries(c).map(([k, v]) => `${k} ${v}`).join(", ");
      };
      const row: Row = {
        tour: tour.name, setting, gapUs: median(got.map((r) => r.jumpUs ?? NaN)),
        loopHz: 1e6 / loopUs, refHz: 1e6 / planned,
        strayDeg: Math.max(0, ...got.map((r) => r.strayRad ?? 0)) / DEG,
        bounds: count((r) => r.jumpBound) || "none", statuses: count((r) => r.status), all: got.length,
      };
      rows.push(row);
      const fs = faults.slice(f0);
      const flown = got.filter((r) => r.status === "Ok" || r.status === "OffPath").length;
      const problems = [
        row.all < 0.8 * SECONDS * row.refHz * n && `${row.all} exposures, ${Math.round(SECONDS * row.refHz * n)} planned`,
        flown < row.all && `${row.all - flown} exposures not flown (${[...new Set(got.filter((r) => r.status !== "Ok" && r.status !== "OffPath").map((r) => `${r.status}:${r.reason}`))].join(", ")})`,
        Math.abs(row.loopHz / row.refHz - 1) > 0.03 && `loop ${row.loopHz.toFixed(1)} Hz, rule ${row.refHz.toFixed(1)} Hz (held by ${row.bounds})`,
        p1.underruns > p0.underruns && `${p1.underruns - p0.underruns} underruns`,
        p1.restarts > p0.restarts && `${p1.restarts - p0.restarts} restarts`,
        fs.length && `faults ${fs.map((f) => `${f.kind}/${f.detail}`).join(",")}`,
      ].filter(Boolean);
      if (problems.length) failures.push(`${tour.name} ${setting}: ${problems.join("; ")}`);
      return { row, gaps };
    };
    const auto = await fly("q 1", {});
    const chain = [auto.row];
    for (const q of [0.5, 0.25, 0]) chain.push((await fly(`q ${q}`, { quality: q }, auto.gaps, q)).row);
    if (!auto.gaps.every(Number.isFinite)) { failures.push(`${tour.name}: q 1 flew no window of some visit`); continue; }
    const meanGap = auto.gaps.reduce((s, g) => s + g, 0) / n;
    const half = (await fly("50% manual", { jumpUs: Math.round(meanGap / 2) })).row;
    if (Math.abs(half.loopHz / chain[1]!.loopHz - 1) > 0.03)
      failures.push(`${tour.name}: a manual half gap loops at ${half.loopHz.toFixed(1)} Hz, q 0.5 at ${chain[1]!.loopHz.toFixed(1)} Hz`);
    if (Math.abs(chain[3]!.refHz - 1e6 / (n * PULSE_US)) > 0.5)
      failures.push(`${tour.name}: q 0 plans ${chain[3]!.refHz.toFixed(1)} Hz, not 1/Σexposure`);
    // Predictions agree to 1 %: a quicker gap never predicts less distortion.
    for (let i = 1; i < chain.length; i++)
      if (!(chain[i]!.strayDeg > 0) || chain[i]!.strayDeg < chain[i - 1]!.strayDeg * 0.99)
        failures.push(`${tour.name}: distortion ${chain[i - 1]!.setting} ${chain[i - 1]!.strayDeg} → ${chain[i]!.setting} ${chain[i]!.strayDeg}`);
    await m.visits([], { repeat: true });
    await sleep(300);
  }
} finally {
  await rig.close();
}
console.log("| Tour | Setting | Gap | Loop | Rule | Distortion | Held by | Statuses |");
console.log("|---|---|---|---|---|---|---|---|");
for (const r of rows)
  console.log(`| ${r.tour} | ${r.setting} | ${(r.gapUs / 1000).toFixed(2)} ms | ${r.loopHz.toFixed(1)} Hz | ${r.refHz.toFixed(1)} Hz | ${(r.strayDeg * 1000).toFixed(1)} mdeg | ${r.bounds} | ${r.statuses} |`);
assert.deepEqual(failures, [], "every gap setting flies its rule");
console.log("104-motion-tour-jumps-sim: passed");
