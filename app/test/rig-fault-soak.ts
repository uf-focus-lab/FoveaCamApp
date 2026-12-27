// The capture sequence with something going wrong, through rendered frames and
// the real detector: a covered display, a changed revision, a lost platform
// step, the output off, Stop. Not part of the unit gate. From app/:
//   ../node_modules/.bin/vitest run -c vitest.soak.config.ts test/rig-fault-soak.ts

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RigRunResult } from "@modules/calibrate-rig/contract";
import { captureHarness, facing, recovered, type HarnessOptions } from "./helpers/capture-harness";
import { painters } from "./helpers/painters";
import { LOST_STEP } from "./helpers/simulated-rig";

let pool: Awaited<ReturnType<typeof painters>>;
beforeAll(async () => { pool = await painters(8); });
afterAll(() => pool.close());

type Before = NonNullable<HarnessOptions["before"]>;
const at = (camera: "C" | "L" | "R", index: number, act: (sim: Parameters<Before>[1]) => void): Before =>
  (moment, sim) => { if (moment.camera === camera && moment.index === index) act(sim); };
let stop = () => {};

const RUNS: Record<string, { before?: Before; expected: Partial<RigRunResult> }> = {
  "nothing": { expected: { skipped: {}, ended: null } },
  "a covered display": { before: at("L", 150, sim => sim.changeViewer({ overlay: true })), expected: { skipped: { display_covered: 1 }, ended: null } },
  "a changed revision": { before: at("C", 60, sim => sim.redraw()), expected: { ended: null } },
  "a lost step": { before: (_, sim) => { if (sim.moves.length === 8) sim.lost = LOST_STEP; }, expected: { skipped: {}, ended: null } },
  "the output off": { before: at("R", 170, sim => { sim.halted = true; }), expected: { skipped: {}, ended: null } },
  "Stop half way": { before: at("L", 180, () => stop()), expected: { ended: { code: "stopped", message: "The run was stopped." } } },
};

describe("two placements of nine poses with", () => {
  it.for(Object.entries(RUNS))("%s", { timeout: 1_200_000 }, async ([name, { before, expected }]) => {
    const { sequence, sim, runs, x } = captureHarness({ platform: true, placements: [facing(1500), facing(3000)], painter: pool.painter, before });
    stop = () => void sequence.stop();
    const operator = setInterval(() => {
      if (runs.at(-1)?.next !== "resume_output") return;
      sim.halted = false;
      sequence.nextPlacement();
    }, 200);
    const result = await sequence.start({ placements: 2, side: 3 }).finally(() => clearInterval(operator)), { reading, ...summary } = result;
    const found = recovered(reading, x), pinned = found.filter(q => q.verdict === "pinned"), worst = pinned.map(q => ({ name: q.name, sigmas: Math.abs(q.error) / q.sigma })).sort((a, b) => b.sigmas - a.sigmas)[0];
    const of = (n: string) => { const q = found.find(f => f.name === n)!; return `${n} ${q.error.toFixed(4)} ± ${q.sigma.toFixed(4)}`; };
    console.log(`${name}: ${JSON.stringify(summary)}\n  pinned ${pinned.length} of ${found.length}, worst ${worst?.name} ${worst?.sigmas.toFixed(1)} sigma; errors ${["wide.f", "wide.cx", "L.x", "L.z", "R.z", "baseline"].map(of).join(", ")}`);
    expect(result).toMatchObject(expected);
  });
});
