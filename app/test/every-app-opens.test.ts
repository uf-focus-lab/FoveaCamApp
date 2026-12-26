// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every app that opens cameras, on the production bundle and the native graph with
// synthetic cameras: its descriptions are taken, a picture comes, and it leaves nothing.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

interface Visit { at: string; app: string; picture: number | null; spun: number | string; errors: string[]; running: number; kinds: string[]; used: string[]; graph: string[]; opens: Record<string, number>; drain: string; disarmed: boolean; powered: boolean; poweredAfter: boolean; listed?: string[]; status: string | null }

const FIRMWARE = process.env.FOVEA_FW_SIM ?? join(__dirname, "../../test/build/fovea-fw-sim");
/** What synthetic cameras cannot do, said by the app; none of it is the graph's. */
const EXPECTED = /No controller connected$|exposures closer than the \d+ µs sensor readout$/;

async function fly(env: object): Promise<Visit[]> {
  const { stdout } = await promisify(execFile)(process.execPath, [join(__dirname, "warm-switch-soak.mjs")],
    { cwd: join(__dirname, ".."), env: { ...process.env, ...env, BRIEF: "1" }, maxBuffer: 1 << 26, timeout: 180_000 });
  return stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Visit).filter(({ at }) => at === "visit");
}

const unexpected = ({ errors }: Visit) => errors.filter((error) => !EXPECTED.test(error));

function checkEveryApp(visits: Visit[]): Record<string, Visit> {
  expect(visits).toHaveLength(12);
  for (const visit of visits) {
    const { app, picture, spun, running, graph, drain } = visit;
    expect({ app, errors: unexpected(visit), graph, drain, disarmed: visit.disarmed, powered: visit.powered || visit.poweredAfter })
      .toEqual({ app, errors: [], graph: [], drain: "ok", disarmed: true, powered: false });
    expect(picture, `${app} shows a picture`).toEqual(expect.any(Number));
    expect(spun, `${app} is ready`).toEqual(expect.any(Number));
    expect(running, app).toBeGreaterThan(0);
    expect(Object.values(visit.opens), `${app} opens each camera once`).toEqual(Object.keys(visit.opens).map(() => 1));
    expect(Object.keys(visit.opens), `${app} opens a camera`).not.toEqual([]);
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
  const named = /^(activate: )?Camera FAKE-R does not run free: ExposureMode is not Timed/;
  expect(manage).toMatchObject({ app: "manage-cameras", listed: ["FAKE-L", "FAKE-C"], status: expect.stringMatching(named) });
  expect(manual).toMatchObject({ app: "manual-control", status: expect.stringMatching(named) });
}, 300_000);

it("a fovea another program holds is named with the reason, and the others show their pictures", async () => {
  const [manage, live, manual] = await fly({ NO_CONTROLLER: "1", FOUND: "held", ONLY: "manage-cameras,liveview,manual-control" }).then((visits) =>
    ["manage-cameras", "liveview", "manual-control"].map((app) => visits.find((visit) => visit.app === app)));
  const named = /^(activate: )?Camera FAKE-R did not open: in use by another program$/;
  expect(manage).toMatchObject({ listed: ["FAKE-L", "FAKE-C"], picture: expect.any(Number), status: expect.stringMatching(named) });
  expect(live).toMatchObject({ picture: expect.any(Number) });
  expect(manual).toMatchObject({ status: expect.stringMatching(named) });
}, 300_000);

// A trigger is refused so when its replacement reaches the controller after it fired: more than
// 4 ms late, for which the suite around this test may starve the host long enough. Flown again.
const LATE = "multi-fovea: Motion fault: Late: Trigger already fired";

it.skipIf(!existsSync(FIRMWARE))("and with the simulated firmware arms vergence, scans and rolls on it", { timeout: 600_000 }, async () => {
  let visits = await fly({ FOVEA_FW_SIM: FIRMWARE });
  for (let flown = 1; flown < 3 && visits.flatMap(unexpected).join() === LATE; flown++) {
    console.warn(`flight ${flown}: ${LATE}; flown again`);
    visits = await fly({ FOVEA_FW_SIM: FIRMWARE });
  }
  const apps = checkEveryApp(visits);
  expect(JSON.parse(apps["mirror-link"]!.used[0]!)).toMatchObject({ verge: true, scan: true });
  expect(JSON.parse(apps["multi-fovea"]!.used[0]!)).toMatchObject({ ok: true });
  for (const app of ["mirror-link", "disparity-scope"]) expect(apps[app]!.kinds, app).toEqual(expect.arrayContaining(["template-match", "vergence", "mirror-out"]));
  expect(apps["multi-fovea"]!.kinds).toContain("multi-track");
});
