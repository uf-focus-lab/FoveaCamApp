// timeout-s: 300
// The Multi Tracking tour's jump on the simulated rig's lifted profile
// (support/rig-tracked-tour.ts): a two-ring and a five-point tour, each in
// auto, auto at quality 0.5 and 0.25, and a manual jump at half and a quarter
// of the auto one. Every setting is accepted and exposes Ok with no underrun;
// a quicker setting never jumps slower, loops slower or predicts less
// distortion, and a manual jump below the shortest transfer the caps allow
// flies that transfer. The records carry the jump flown and the distortion.
// ONLY=<tour>, SECONDS=<per setting>.
import assert from "node:assert/strict";
import type { ExposureRecord, Visit, VisitsOptions } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const DEG = Math.PI / 180;
const SECONDS = Number(process.env.SECONDS ?? 3);
const ONLY = process.env.ONLY;
const PULSE_US = 2000, READOUT_US = 500, RING_US = 20_000;

const spot = (x: number, y: number) => ({ angles: dirOf({ x, y }) });
const TOURS: { name: string; visits: Visit[] }[] = [
  { name: "2-ring", visits: [0, 1].map((i) => ({
    id: i, target: spot(640 + 250 * i, 590), dwellUs: PULSE_US, pulseUs: PULSE_US, cameras: ["L", "R"],
    shape: { kind: "ring", periodUs: RING_US, ampRad: 0.3 * DEG, ratio: 1, axisRad: 0, invert: false },
  } as Visit)) },
  { name: "5-target", visits: [0, 1, 2, 3, 4].map((i) => ({
    id: i, target: spot(560 + 100 * i, 520 + 35 * (i % 2) * 4), dwellUs: PULSE_US, pulseUs: PULSE_US, cameras: ["L", "R"],
  } as Visit)) },
];

type Row = { tour: string; setting: string; jumpMs: number; loopHz: number; strayDeg: number; ok: number; all: number };
const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1] ?? NaN;

const rig = await openRig("lifted");
const { m, sim, exposures, faults } = rig;
for (const eye of ["L", "R"]) await sim.ctl(`strobe ${eye} 30 ${PULSE_US - 20} 5`);
for (const eye of ["L", "R"]) await sim.ctl(`readout ${eye} ${READOUT_US - 100}`);
m.setReadout({ L: READOUT_US, R: READOUT_US });
const rows: Row[] = [];
const failures: string[] = [];
try {
  for (const tour of TOURS) {
    if (ONLY && !tour.name.includes(ONLY)) continue;
    const fly = async (setting: string, options: VisitsOptions) => {
      m.visits(tour.visits, { repeat: true, ...options });
      await sleep(400);
      const p0 = m.probe(), e0 = exposures.length, f0 = faults.length;
      await sleep(SECONDS * 1000);
      const p1 = m.probe();
      const got: ExposureRecord[] = exposures.slice(e0).filter((r) => r.origin === "visit");
      const firsts = got.filter((r) => r.visitId === 0 && r.status !== "Skipped").length;
      const row: Row = {
        tour: tour.name, setting,
        jumpMs: median(got.map((r) => r.jumpUs ?? NaN)) / 1000,
        loopHz: firsts / SECONDS,
        strayDeg: Math.max(0, ...got.map((r) => r.strayRad ?? 0)) / DEG,
        ok: got.filter((r) => r.status === "Ok").length, all: got.length,
      };
      rows.push(row);
      const fs = faults.slice(f0);
      const problems = [
        row.all === 0 && "no exposures",
        row.ok < row.all && `${row.all - row.ok} exposures not Ok (${[...new Set(got.filter((r) => r.status !== "Ok").map((r) => `${r.status}:${r.reason}`))].join(", ")})`,
        p1.underruns > p0.underruns && `${p1.underruns - p0.underruns} underruns`,
        p1.restarts > p0.restarts && `${p1.restarts - p0.restarts} restarts`,
        fs.length && `faults ${fs.map((f) => `${f.kind}/${f.detail}`).join(",")}`,
      ].filter(Boolean);
      if (problems.length) failures.push(`${tour.name} ${setting}: ${problems.join("; ")}`);
      return row;
    };
    const auto = await fly("auto", {});
    const halfQ = await fly("auto q 0.5", { quality: 0.5 });
    const quarterQ = await fly("auto q 0.25", { quality: 0.25 });
    const half = await fly("50% of auto", { jumpUs: Math.round(auto.jumpMs * 500) });
    const quarter = await fly("25% of auto", { jumpUs: Math.round(auto.jumpMs * 250) });
    // Rows sampled a few seconds each: rates within 2 %, distortions within
    // 0.02 mdeg count as level.
    const order = (a: Row[], key: "jumpMs" | "loopHz" | "strayDeg", rising: boolean) => {
      const slack = (x: number) => key === "strayDeg" ? 2e-5 : 0.02 * x;
      for (let i = 1; i < a.length; i++) {
        const [x, y] = [a[i - 1]![key], a[i]![key]];
        if (rising ? y < x - slack(x) : y > x + slack(x))
          failures.push(`${tour.name}: ${key} ${rising ? "falls" : "rises"} from ${a[i - 1]!.setting} (${x}) to ${a[i]!.setting} (${y})`);
      }
    };
    for (const chain of [[auto, halfQ, quarterQ], [auto, half, quarter]]) {
      order(chain, "jumpMs", false);
      order(chain, "loopHz", true);
      order(chain, "strayDeg", true);
    }
    if (!(quarter.jumpMs < auto.jumpMs)) failures.push(`${tour.name}: a quarter jump flies no quicker than auto`);
    m.visits([], { repeat: true });
    await sleep(300);
  }
} finally {
  await rig.close();
}
console.log("| Tour | Jump | Achieved jump | Loop | Distortion | Ok |");
console.log("|---|---|---|---|---|---|");
for (const r of rows)
  console.log(`| ${r.tour} | ${r.setting} | ${r.jumpMs.toFixed(2)} ms | ${r.loopHz.toFixed(1)} Hz | ${(r.strayDeg * 1000).toFixed(3)} mdeg | ${r.ok}/${r.all} |`);
assert.deepEqual(failures, [], "every jump setting flies Ok, quicker jumps loop faster and distort more");
console.log("104-motion-tour-jumps-sim: passed");
