// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A visit on the rig: a reload moves nothing, 50 switches disarm in between, a crashed page ends it with its files closed.
import { join } from "node:path";
import { apart, exitOf, gone, main, open, page, recording, sleep } from "../lib.mjs";

const STILL_V = 0.1, SWITCHES = 50, READY_MS = 1300, STRIP = { x: 840, y: 575 };
/** What steers each app, and the state that keeps its mirrors where it put them. */
const STEER = {
  "manual-control": (app) => app.command("steer", { mode: "pixel", value: STRIP }),
  "split-tracking": (app) => Promise.all(["L", "R"].map((eye) => app.command("steerEye", { eye, volt: { x: 20, y: 12 } }))),
  "disparity-scope": async (app) => {
    await app.command("pauseVergence", true);
    for (const phase of ["down", "up"]) await app.command("pointer", { p: STRIP, buttons: phase === "up" ? 0 : 1, phase });
  },
  "mirror-link": (app) => app.command("steer", STRIP),
};
const reload = (id) => page(id, "const loaded = new Promise((done) => w.webContents.once('did-finish-load', done)); w.webContents.reload(); await loaded;");
const byLine = (times) => { const sorted = [...times].sort((a, b) => a - b); return `median ${Math.round(sorted[sorted.length >> 1])}, worst ${Math.round(sorted.at(-1))} ms`; };

export default async function ({ row, profile }) {
  for (const [id, steer] of Object.entries(STEER)) {
    const app = await open(id);
    await app.output(true);
    await steer(app);
    await sleep(1500);
    const from = await app.volts(), moved = await app.moved(from, async () => { await reload(id); await sleep(3000); });
    const same = (await main("return api.instances()")).some((other) => other.id === app.instance && other.phase === "live");
    const { active, status } = await app.snapshot();
    row(`${id}: a reload while steering moves no mirror`, same && active && !status?.error && Math.max(...from.map(Math.abs)) > 1 && moved < STILL_V, `${app.instance}, at ${from.map((v) => v.toFixed(1)).join(", ")} V, moved ${moved} V`);
    if (id !== "mirror-link") continue;

    const flown = async () => (await app.telemetry()).perf.motion;
    if (await app.command("startScan") !== true) throw new Error(`the scan did not start: ${JSON.stringify((await app.telemetry()).scan_blocked)}`);
    await sleep(2000);
    const centre = await app.volts(), before = await flown();
    const shifted = await app.moved(centre, async () => { await reload(id); await sleep(3000); });
    const after = await flown(), gained = Object.fromEntries(Object.entries(after.exposures).map(([name, n]) => [name, n - before.exposures[name]]));
    row("mirror-link: a scan goes on through a reload", !await gone(app.instance, 0) && after.running && gained.ok > 100 && gained.missed + gained.late + gained.other === 0 && shifted < STILL_V, { ...gained, movedV: shifted });

    const file = join(profile, "crash.fcap");
    await app.command("startRecording", { path: file });
    await sleep(3000);
    await crash(row, app, id, file, "mirror-link: a page crash in a scan that is being recorded");
  }

  const manual = await open("manual-control"), file = join(profile, "crash-manual.fcap");
  await manual.output(true);
  await STEER["manual-control"](manual);
  await manual.command("startRecording", { path: file });
  await sleep(3000);
  await crash(row, manual, "manual-control", file, "manual-control: a page crash while recording");

  const readyMs = [], wrong = [];
  let last = null;
  for (let k = 0; k <= SWITCHES; k++) {
    const id = ["split-tracking", "manual-control"][k % 2];
    const app = await open(id, { direct: last !== null });
    if (last) {
      readyMs.push(app.readyMs);
      const exit = await exitOf(last.instance), step = (name) => exit?.steps.find((done) => done.step === name)?.outcome;
      const armed = (await app.telemetry("controller")).enabled;
      if (exit?.outcome !== "acked" || step("mirrors") !== "disarmed" || step("cameras") !== "released" || Date.parse(exit.at) > app.connectedAt || armed) wrong.push({ k, id, exit, armed });
    }
    await app.output(true);
    await STEER[id](app);
    await sleep(500);
    if (apart(await app.volts(), [0, 0, 0, 0]) < 1) wrong.push({ k, id, stands: await app.volts() });
    last = app;
  }
  row(`${SWITCHES} switches, each ready within ${READY_MS} ms`, Math.max(...readyMs) < READY_MS, byLine(readyMs));
  row("each switch disarms the mirrors and releases the cameras before the next app has the controller", !wrong.length, wrong.length ? wrong.slice(0, 3) : "all acked");
}

async function crash(row, app, id, file, what) {
  await page(id, "w.webContents.forcefullyCrashRenderer();");
  const closed = await gone(app.instance), exit = await exitOf(app.instance);
  const windows = await main("return api.manager.windows().map((w) => w.class)");
  const read = await recording(file).catch(({ message }) => message), counts = read.counts ?? {};
  row(`${what} disarms and closes the file`, closed && exit?.outcome === "acked" && exit.steps.some(({ step, outcome }) => step === "mirrors" && outcome === "disarmed") && windows.includes("welcome") && !windows.includes("app") && Object.values(counts).filter((n) => n > 30).length >= 3,
    { exit: exit?.outcome, steps: exit?.steps.map(({ step, outcome, ms }) => `${step} ${outcome} ${ms} ms`), windows, file: read.counts ?? read });
}
