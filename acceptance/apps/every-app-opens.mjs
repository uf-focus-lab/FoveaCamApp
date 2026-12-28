// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every app that opens cameras, on the production bundle and the native graph with
// synthetic cameras: its descriptions are taken, a picture comes, a reload
// of its window restarts nothing, and it leaves nothing. No rig.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ROOT } from "../lib.mjs";

const FIRMWARE = process.env.FOVEA_FW_SIM ?? join(ROOT, "test/build/fovea-fw-sim");
/** What synthetic cameras cannot do, said by the app; none of it is the graph's. */
const EXPECTED = /No controller connected$|exposures closer than the \d+ µs sensor readout$/;
// A trigger is refused so when its replacement reaches the controller after it fired: more than
// 4 ms late, for which a busy host may starve it long enough. Flown again.
const LATE = "multi-fovea: Motion fault: Late: Trigger already fired";

async function fly(env, ...apps) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(ROOT, "app/test/warm-switch-soak.mjs"), ...apps.length ? [apps.join()] : []],
    { cwd: join(ROOT, "app"), env: { ...process.env, ...env, BRIEF: "1" }, maxBuffer: 1 << 26, timeout: 180_000 });
  return stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).filter(({ at }) => at === "visit");
}
const unexpected = ({ errors }) => errors.filter((error) => !EXPECTED.test(error));
const reloaded = ({ reload }) => !reload.restarted.length && !reload.gone.length && reload.opens && reload.seen && !reload.lostPower;
const clean = (visit) => reloaded(visit) && !unexpected(visit).length && !visit.graph.length && visit.drain === "ok" && visit.disarmed && !visit.powered && !visit.poweredAfter
  && visit.picture !== null && typeof visit.spun === "number" && visit.running > 0
  && Object.keys(visit.opens).length > 0 && Object.values(visit.opens).every((times) => times === 1);
function everyApp(row, what, visits) {
  const bad = visits.filter((visit) => !clean(visit)).map(({ app, errors, graph, drain, picture, spun, opens, reload }) => ({ app, errors, graph, drain, picture, spun, opens, reload }));
  row(what, visits.length === 12 && !bad.length, bad.length ? bad : `${visits.length} apps, pictures within ${Math.round(Math.max(...visits.map(({ picture }) => picture)))} ms`);
}

export default async function ({ row }) {
  everyApp(row, "no controller", await fly({ NO_CONTROLLER: "1" }));
  everyApp(row, "a killed app left the foveas in trigger mode", await fly({ NO_CONTROLLER: "1", FOUND: "armed" }));

  const refused = await fly({ NO_CONTROLLER: "1", FOUND: "refusing" }, "manage-cameras", "manual-control");
  const [refusing, manual] = ["manage-cameras", "manual-control"].map((app) => refused.find((visit) => visit.app === app));
  const stuck = /^(activate: )?Camera FAKE-R does not run free: ExposureMode is not Timed/;
  row("a fovea that refuses free run is named", refusing.listed.join() === "FAKE-L,FAKE-C" && [refusing, manual].every(({ status }) => stuck.test(status)), manual.status);

  const held = await fly({ NO_CONTROLLER: "1", FOUND: "held" }, "manage-cameras", "single-capture", "manual-control");
  const of = (app) => held.find((visit) => visit.app === app), busy = /^(activate: )?Camera FAKE-R did not open: in use by another program$/;
  row("a fovea another program holds is named, the others show", of("manage-cameras").listed.join() === "FAKE-L,FAKE-C" && of("manage-cameras").picture !== null
    && of("liveview").picture !== null && ["manage-cameras", "manual-control"].every((app) => busy.test(of(app).status)), of("manual-control").status);

  if (!existsSync(FIRMWARE)) return row("simulated firmware", false, `${FIRMWARE} is not built: cmake --build test/build --target fovea-fw-sim`);
  let visits = await fly({ FOVEA_FW_SIM: FIRMWARE });
  for (let flown = 1; flown < 3 && visits.flatMap(unexpected).join() === LATE; flown++) visits = await fly({ FOVEA_FW_SIM: FIRMWARE });
  everyApp(row, "simulated firmware", visits);
  const at = Object.fromEntries(visits.map((visit) => [visit.app, visit])), used = (app) => { try { return JSON.parse(at[app].used[0]); } catch { return {}; } };
  const servo = ["template-match", "vergence", "mirror-out"], has = (app, kinds) => kinds.every((kind) => at[app].kinds.includes(kind));
  row("on it MirrorLink verges and scans, Multi-Fovea rolls", used("mirror-link").verge === true && used("mirror-link").scan === true && used("multi-fovea").ok === true
    && has("mirror-link", servo) && has("disparity-scope", servo) && has("multi-fovea", ["multi-track"]), [at["mirror-link"].used[0], at["multi-fovea"].used[0]]);
}
