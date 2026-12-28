// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Each app that took the common shape, closed in the middle of its work, and opened again with Retry after another program held a camera.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { close, exitOf, gone, open, page, recording, ROOT, sleep } from "../lib.mjs";

const RETRY = ["multi-fovea", "calibrate-drift", "calibrate-distortion", "calibrate-rig", "disparity-scope", "split-tracking", "manual-control"];
const target = (id, x, y) => ({ id, label: id, enabled: true, eyes: "stereo", distanceMm: null, location: { kind: "fixed", angle: { x, y } }, program: { kind: "object", exposureUs: 2000 } });
const SETTINGS = { study: "quick", source: "rig", autoAlign: true, eye: "both", hz: 1000, dutyPct: 1, thresholdPct: 3, amplitudeV: 0.5, gainDb: 14, autoGain: true, aimLimitV: 20 };

/** Holds one camera from a process of its own until \`end\`. */
const HOLDER = `const { createRequire } = require("node:module"), [, root, serial] = process.argv;
  const { Camera } = createRequire(root + "/app/package.json")(root + "/core/dist/index.cjs").Aravis;
  Camera.list().then((all) => {
    const held = all.find((camera) => camera.serial === serial);
    for (const camera of all) if (camera !== held) camera.release();
    console.log(held ? "held" : "absent");
    process.stdin.once("end", () => { held?.release(); process.exit(0); }).resume();
  });`;
async function holding(serial) {
  const child = spawn(process.execPath, ["-e", HOLDER, ROOT, serial], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((done) => child.once("exit", done));
  const said = await Promise.race([new Promise((done) => child.stdout.once("data", (data) => done(String(data).trim()))), exited.then(() => "ended"), sleep(15_000).then(() => "no answer in 15 s")]);
  const end = async () => { child.stdin.end(); await Promise.race([exited, sleep(5000)]); child.kill("SIGKILL"); };
  if (said !== "held") { await end(); throw new Error(`the holder of ${serial}: ${said}`); }
  return end;
}

const RETRY_BUTTON = `(() => {
  const button = [...document.querySelectorAll("button")].find((b) => /^(retry|try again)$/i.test(b.title || b.textContent.trim()));
  button?.click();
  return !!button;
})()`;

/** Closes the app's window as a click does, in the middle of its work. */
async function leave(app, id) {
  const t0 = performance.now();
  await page(id, "w.close();");
  const ended = await gone(app.instance, 15_000), exit = await exitOf(app.instance), step = (name) => exit?.steps.find((done) => done.step === name)?.outcome;
  return { ok: ended && exit?.outcome === "acked" && step("mirrors") === "disarmed" && step("cameras") === "released", detail: { exit: exit?.outcome, ms: Math.round(performance.now() - t0), steps: exit?.steps.map(({ step, outcome }) => `${step} ${outcome}`).join(", ") } };
}
const roles = async (app) => Object.fromEntries(Object.entries((await app.telemetry()).views).map(([serial, { role }]) => [role ?? serial, serial]));
const frames = async (app) => Object.fromEntries(Object.entries((await app.command("perfSnapshot", undefined, "system")).workloads).filter(([node]) => /^camera\/[^/]+\/convert$/.test(node)).map(([node, { inputs }]) => [node.split("/")[1], inputs?.frame?.count ?? 0]));
async function cameras() {
  const app = await open("manage-cameras", { chooses: true });
  await app.command("refresh");
  await app.until("telemetry.views", (views) => Object.keys(views).length >= 3, 8000);
  await sleep(1500);
  return app;
}
async function runFree() {
  const app = await cameras(), from = await frames(app);
  await sleep(2000);
  const to = await frames(app), gained = Object.fromEntries(Object.entries(to).map(([serial, n]) => [serial, n - (from[serial] ?? 0)]));
  return { ok: Object.keys(gained).length >= 3 && Object.values(gained).every((n) => n > 20), gained };
}

export default async function ({ row, profile }) {
  let left = null;
  for (const [what, work] of Object.entries({ manageCameras, multiFovea, mirrorDynamics, ...Object.fromEntries(RETRY.map((id) => [id, () => retry(row, id, left)])) }))
    try { left = await work(row, profile) ?? left; } catch (error) { row(`${what} ran to its end`, false, String(error.message ?? error).slice(0, 300)); await close().catch(() => {}); }
}

/** The Agent API refuses `set`, whose value has no type. */
const role = (app, serial, value) => app.execute(`return await api.session("manage-cameras").invokeCommand("set", { serial: ${JSON.stringify(serial)}, key: "role", value: ${JSON.stringify(value)} }, { by: { kind: "agent" } });`);

/** Gives the left camera's serial. */
async function manageCameras(row) {
  const manage = await cameras(), { C, L } = await roles(manage);
  if (!C || !L) throw new Error("no left or wide camera has its role");
  await manage.output(true);
  try {
    await role(manage, C, undefined); // the test pulses every camera with a role, and the wide one always runs free
    if ((await roles(manage)).C) throw new Error("the wide camera kept its role");
    manage.command("testTrigger").catch(() => {});
    await sleep(400);
    const left = await leave(manage, "manage-cameras"), free = await runFree();
    row("manage-cameras: closed in a trigger test, the cameras run free", left.ok && free.ok, { ...left.detail, frames: free.gained });
  } finally {
    await role(await cameras(), C, "C");
  }
  return L;
}

async function multiFovea(row, profile) {
  const tour = await open("multi-fovea"), file = join(profile, "tour.fcap");
  await tour.output(true);
  await tour.until("telemetry.rolling.phase", (phase) => phase === "running", 3000);
  await tour.command("stopRolling");
  await sleep(500);
  await tour.command("startRolling", { targets: [target("a", 0.03, 0.02), target("b", -0.03, 0.02)] });
  await sleep(1500);
  await tour.command("startRecording", { path: file });
  await sleep(3000);
  const { rolling } = await tour.telemetry(), left = await leave(tour, "multi-fovea");
  const read = await recording(file).catch(({ message }) => message), counts = read.counts ?? {};
  row("multi-fovea: closed while it tours and records, the file reads back", rolling.phase === "running" && left.ok && Object.values(counts).filter((n) => n > 30).length >= 3, { phase: rolling.phase, ...left.detail, file: read.counts ?? read });
}

async function mirrorDynamics(row) {
  const mirrors = await open("calibrate-dynamics", { chooses: true });
  await mirrors.output(true);
  await mirrors.command("prepare", SETTINGS);
  await mirrors.until("telemetry.phase", (phase) => phase === "running" || phase === "fault", 15_000);
  for (const t0 = Date.now(); Date.now() - t0 < 90_000; await sleep(200)) { // on to Scan, as far as the light lets it
    const { phase, step, busy, steps } = await mirrors.telemetry();
    if (phase !== "running" || step === "scan" && busy || !busy && steps[step] !== "passed") break;
    if (!busy) await mirrors.command("advance");
  }
  const { step, busy, phase, message } = await mirrors.telemetry(), away = await leave(mirrors, "calibrate-dynamics"), after = await runFree();
  row(`calibrate-dynamics: closed ${step === "scan" && busy ? "in its scan" : `at ${step} (Scan needs one LED in a dim room)`}, the cameras run free`, step !== null && away.ok && after.ok, { phase, step, busy, message, ...away.detail, frames: after.gained });
}

async function retry(row, id, serial) {
  if (!serial) throw new Error("no camera to hold: its role was not read");
  await close();
  const release = await holding(serial);
  let failed, app;
  try { app = await open(id, { held: true }); failed = (await app.snapshot()).status; } finally { await release(); }
  const clicked = await page(id, `return await w.webContents.executeJavaScript(${JSON.stringify(RETRY_BUTTON)}, true)`);
  const ms = await app.until("telemetry.ready", Boolean, 15_000);
  row(`${id}: Retry opens it once the camera is free`, !!failed?.error && clicked && ms !== null && !(await app.snapshot()).status?.error, { reason: failed?.error ?? app.reason, clicked, readyMs: ms });
}
