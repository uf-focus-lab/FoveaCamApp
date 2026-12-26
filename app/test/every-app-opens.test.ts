// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every app that opens cameras, on the production bundle and the native graph with
// synthetic cameras: its descriptions are taken, a picture comes, and it leaves nothing.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

interface Visit { at: string; app: string; picture: number | null; spun: number | string; errors: string[]; running: number; kinds: string[]; used: string[]; graph: string[]; drain: string }

const FIRMWARE = process.env.FOVEA_FW_SIM ?? join(__dirname, "../../test/build/fovea-fw-sim");
/** What synthetic cameras cannot do, said by the app; none of it is the graph's. */
const EXPECTED = /No controller connected$|exposures closer than the \d+ µs sensor readout$/;

async function visitEveryApp(env: object): Promise<Record<string, Visit>> {
  const { stdout } = await promisify(execFile)(process.execPath, [join(__dirname, "warm-switch-soak.mjs")],
    { cwd: join(__dirname, ".."), env: { ...process.env, ...env, BRIEF: "1" }, maxBuffer: 1 << 26 });
  const visits = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Visit).filter(({ at }) => at === "visit");
  expect(visits).toHaveLength(12);
  for (const { app, picture, spun, errors, running, graph, drain } of visits) {
    expect({ app, errors: errors.filter((error) => !EXPECTED.test(error)), graph, drain }).toEqual({ app, errors: [], graph: [], drain: "ok" });
    expect(picture, `${app} shows a picture`).toEqual(expect.any(Number));
    expect(spun, `${app} is ready`).toEqual(expect.any(Number));
    expect(running, app).toBeGreaterThan(0);
  }
  return Object.fromEntries(visits.map((visit) => [visit.app, visit]));
}

it("every app opens its cameras through the native graph", async () => {
  await visitEveryApp({ NO_CONTROLLER: "1" });
}, 300_000);

it("and when a killed app left the foveas in trigger mode and nothing recorded", async () => {
  await visitEveryApp({ NO_CONTROLLER: "1", FOUND: "armed" });
}, 300_000);

// The firmware runs in real time beside the whole suite: a host that starved the motion thread
// has another flight, a defect fails them all.
it.skipIf(!existsSync(FIRMWARE))("and with the simulated firmware arms vergence, scans and rolls on it", { retry: 2, timeout: 300_000 }, async () => {
  const apps = await visitEveryApp({ FOVEA_FW_SIM: FIRMWARE });
  expect(JSON.parse(apps["mirror-link"]!.used[0]!)).toMatchObject({ verge: true, scan: true });
  expect(JSON.parse(apps["multi-fovea"]!.used[0]!)).toEqual({ ok: true });
  for (const app of ["mirror-link", "disparity-scope"]) expect(apps[app]!.kinds, app).toEqual(expect.arrayContaining(["template-match", "vergence", "mirror-out"]));
  expect(apps["multi-fovea"]!.kinds).toContain("multi-track");
});
