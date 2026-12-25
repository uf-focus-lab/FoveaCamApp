// The whole capture plan over a hidden rig: about a thousand rendered pictures
// through the real detector, sequence and solver, minutes long. Not part of the
// unit gate. From app/:
//   ../node_modules/.bin/vitest run -c vitest.soak.config.ts test/rig-capture-soak.ts
// RIG_CAPTURE_DIR keeps the evidence, for scripts/rig-solve.py run.

import { afterAll, beforeAll, describe, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvidenceLog } from "@modules/calibrate-rig/evidence";
import { createRigSolver } from "@modules/calibrate-rig/rig-solver";
import { captureHarness, facing, recovered, type HarnessOptions } from "./helpers/capture-harness";
import { buildWorker, painters } from "./helpers/painters";

const folder = process.env.RIG_CAPTURE_DIR ?? mkdtempSync(join(tmpdir(), "rig-capture-"));
let pool: Awaited<ReturnType<typeof painters>>, solverFile = "";
beforeAll(async () => {
  pool = await painters(8);
  solverFile = await buildWorker("modules/calibrate-rig/rig-solver-worker.ts");
});
afterAll(() => pool.close());

const PLANS: Record<string, { options: HarnessOptions; placements: number }> = {
  "two placements": { placements: 2, options: { platform: true, placements: [facing(1500), facing(3000)] } },
  "two placements and the display turned": { placements: 3, options: { platform: true, seed: 2, placements: [facing(1500), facing(3000), facing(3000, true)] } },
  "one hand-placed display": { placements: 1, options: { placements: [facing(1500)] } },
  "six hand-placed displays": { placements: 6, options: { placements: [
    [0, 0, 0, 10, -5, 1500], [0.02, 0.45, 0.03, -60, 10, 1550], [-0.4, 0.02, -0.02, 20, 30, 1600], [0.01, -0.5, 0.02, 40, 0, 1900], [0.35, 0.1, 0.01, 0, -40, 2400], [0.03, 0.3, 1.55, 10, 0, 3000]] } },
};

describe("a whole run", () => {
  it.concurrent.for(Object.entries(PLANS))("%s", { timeout: 3_600_000 }, async ([name, { options, placements }], { expect }) => {
    const log = createEvidenceLog(join(folder, name.replaceAll(" ", "-")));
    const previewMs: number[] = [];
    const { sequence, sim, x } = captureHarness({ ...options, log, painter: pool.painter, solver: terms => {
      const solver = createRigSolver(terms, solverFile);
      return { ...solver, async add(pose) { const started = performance.now(), got = await solver.add(pose); previewMs.push(performance.now() - started); return got; } };
    } });
    const result = await sequence.start({ placements }), found = recovered(result.reading, x);
    const { reading: _, ...summary } = result;
    console.log(`${name}: ${JSON.stringify(summary)}\nfaults ${JSON.stringify(sequence.state.faults)}, bloom ${JSON.stringify(sequence.state.bloomPx)}, dots ${JSON.stringify(sequence.state.dots)}, `
      + `${sim.pictures} pictures, preview ${Math.round(previewMs.reduce((a, b) => a + b, 0) / previewMs.length)} ms a pose, ${Math.round(Math.max(...previewMs))} at most, evidence ${(log.bytes / 1e6).toFixed(1)} MB at ${log.path}\n`
      + found.map(q => `  ${q.name.padEnd(24)} true ${q.truth.toFixed(5).padStart(12)}  error ${q.error.toFixed(5).padStart(10)}  sigma ${q.sigma.toFixed(5).padStart(10)}  ${q.verdict}`).join("\n"));
    expect(result.ended).toBeNull();
    for (const q of found) if (q.verdict === "pinned") expect.soft(Math.abs(q.error), q.name).toBeLessThan(5 * Math.max(q.sigma, 1e-9));
  });
});
