// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every app that opens cameras, on the production bundle and the native graph with
// synthetic cameras: its descriptions are taken, a picture comes, and it leaves nothing.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

interface Visit { at: string; app: string; picture: number | null; spun: number | string; errors: string[]; running: number; kinds: string[]; used: string[]; graph: string[]; drain: string; listed?: string[]; status: string | null }

const FIRMWARE = process.env.FOVEA_FW_SIM ?? join(__dirname, "../../test/build/fovea-fw-sim");
/** What synthetic cameras cannot do, said by the app; none of it is the graph's. */
const EXPECTED = /No controller connected$|exposures closer than the \d+ µs sensor readout$/;

async function fly(env: object): Promise<Visit[]> {
  const { stdout } = await promisify(execFile)(process.execPath, [join(__dirname, "warm-switch-soak.mjs")],
    { cwd: join(__dirname, ".."), env: { ...process.env, ...env, BRIEF: "1" }, maxBuffer: 1 << 26 });
  return stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Visit).filter(({ at }) => at === "visit");
}

const unexpected = ({ errors }: Visit) => errors.filter((error) => !EXPECTED.test(error));

function checkEveryApp(visits: Visit[]): Record<string, Visit> {
  expect(visits).toHaveLength(12);
  for (const visit of visits) {
    const { app, picture, spun, running, graph, drain } = visit;
    expect({ app, errors: unexpected(visit), graph, drain }).toEqual({ app, errors: [], graph: [], drain: "ok" });
    expect(picture, `${app} shows a picture`).toEqual(expect.any(Number));
    expect(spun, `${app} is ready`).toEqual(expect.any(Number));
    expect(running, app).toBeGreaterThan(0);
  }
  return Object.fromEntries(visits.map((visit) => [visit.app, visit]));
}

it("every app opens its cameras through the native graph", async () => {
  checkEveryApp(await fly({ NO_CONTROLLER: "1" }));
}, 300_000);

it("and when a killed app left the foveas in trigger mode and nothing recorded", async () => {
  checkEveryApp(await fly({ NO_CONTROLLER: "1", FOUND: "armed" }));
}, 300_000);

it("a fovea that refuses free run is named, by Manage Cameras beside the other two and by an app that needs it", async () => {
  const [manage, manual] = await fly({ NO_CONTROLLER: "1", FOUND: "refusing", ONLY: "manage-cameras,manual-control" });
  const named = /^Camera FAKE-R does not run free: ExposureMode is not Timed/;
  expect(manage).toMatchObject({ app: "manage-cameras", listed: ["FAKE-L", "FAKE-C"], status: expect.stringMatching(named) });
  expect(manual).toMatchObject({ app: "manual-control", status: expect.stringMatching(named) });
}, 300_000);

// A trigger is refused so when its replacement reaches the controller after it fired. The host
// replaces none that opens within its lead and freeze, LATE_US, so either the host was starved of the
// processor for longer, which the suite around this test may do and is flown again, or its clock
// pair is that wrong, which `clock` below would show.
const LATE = "multi-fovea: Motion fault: Late: Trigger already fired";
const LATE_US = 3000 + 1000;
/** The clock model's bound on the rate between the two clocks, in µs per ms. */
const MAX_DRIFT = 0.5;

it.skipIf(!existsSync(FIRMWARE))("and with the simulated firmware arms vergence, scans and rolls on it", { timeout: 600_000 }, async () => {
  let visits = await fly({ FOVEA_FW_SIM: FIRMWARE });
  const used = () => JSON.parse(visits.find(({ app }) => app === "multi-fovea")!.used[0]!);
  const checkClock = () => { const { ageMs, errorUs } = used().clock; expect(errorUs + ageMs * MAX_DRIFT, `clock pair ${ageMs} ms old, ${errorUs} µs off`).toBeLessThan(LATE_US); };
  for (let flown = 1; flown < 3 && visits.flatMap(unexpected).join() === LATE; flown++) {
    checkClock();
    console.warn(`flight ${flown}: ${LATE}, clock ${JSON.stringify(used().clock)}; flown again`);
    visits = await fly({ FOVEA_FW_SIM: FIRMWARE });
  }
  const apps = checkEveryApp(visits);
  checkClock();
  expect(JSON.parse(apps["mirror-link"]!.used[0]!)).toMatchObject({ verge: true, scan: true });
  expect(used()).toMatchObject({ ok: true });
  for (const app of ["mirror-link", "disparity-scope"]) expect(apps[app]!.kinds, app).toEqual(expect.arrayContaining(["template-match", "vergence", "mirror-out"]));
  expect(apps["multi-fovea"]!.kinds).toContain("multi-track");
});
