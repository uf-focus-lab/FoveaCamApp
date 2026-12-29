// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What every acceptance script needs: a development build on a throwaway profile, and its Agent API.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { open as openFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The checkout under test, built: this one unless FOVEA_CHECKOUT names another. */
export const ROOT = resolve(process.env.FOVEA_CHECKOUT ?? join(import.meta.dirname, ".."));
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const seconds = async (s, each) => { for (const end = performance.now() + s * 1000; performance.now() < end; await sleep(8)) await each(); };
const attempt = (work) => { try { return work(); } catch { return null; } };

const OWNER = join(homedir(), "Library/Application Support/fovea-cam-app/store");
const LOCK = "/private/tmp/fovea-quiet.lock", TOKEN = join(LOCK, `acceptance-${process.pid}`);
/** A digest of the owner's store, to show that a run left it alone. */
export const ownerStore = () => {
  const hash = createHash("sha1");
  for (const file of readdirSync(OWNER, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort())
    hash.update(file).update(readFileSync(file));
  return hash.digest("hex");
};

/** Takes the machine's quiet lock, or says who has it: never remove another's. Returns what gives it back.
 *  A gate that started this run holds it already. */
export function hold() {
  if (attempt(() => readdirSync(LOCK).join()) === `gate-${process.ppid}`) return () => {};
  if (attempt(() => mkdirSync(LOCK) ?? true) === null) throw new Error(`${LOCK} is held by ${readdirSync(LOCK).join() || "someone unnamed"}`);
  writeFileSync(TOKEN, "");
  return () => { unlinkSync(TOKEN); rmdirSync(LOCK); };
}
/** Starts the build on a throwaway profile: a copy of the owner's calibration and the rig, or, without
 *  the rig, an empty one that may not touch any device. */
export async function start(out, { rig = true } = {}) {
  const running = () => execFileSync("/bin/ps", ["-axo", "command"], { encoding: "utf8" }).split("\n").filter((line) => /^\S*(FoveaCam\.app|electron\/dist\/Electron\.app)\/Contents\/MacOS/.test(line));
  let others = rig ? running() : [];
  for (let k = 0; others.length && k < 40; k++) { await sleep(250); others = running(); } // the janitor of a run just ended
  if (others.length) throw new Error(`Another FoveaCam may hold the cameras: ${others[0]}`);
  const profile = mkdtempSync("/private/tmp/fovea-acceptance-");
  let child;
  const alive = () => child && attempt(() => process.kill(-child.pid, 0));
  /** Quits the app as its menu does; false when it had to be stopped. */
  const quit = async () => {
    if (!alive()) return true;
    await main("setTimeout(() => api.app.quit(), 100)").catch(() => {});
    for (let k = 0; k < 60 && alive(); k++) await sleep(250);
    return !attempt(() => process.kill(-child.pid, "SIGTERM")); // our own process group only
  };
  const end = async () => {
    await quit();
    rmSync(profile, { recursive: true, force: true });
  };
  try {
    if (rig) cpSync(OWNER, join(profile, "store"), { recursive: true });
    else mkdirSync(join(profile, "store"));
    const config = join(profile, "store/config.json");
    writeFileSync(config, JSON.stringify({ ...attempt(() => JSON.parse(readFileSync(config, "utf8"))), default_save_dir: profile }));
    // `npm run dev` passes Electron no flags: a wrapper in its place adds --agent-api.
    const electron = createRequire(join(ROOT, "package.json"))("electron");
    const wrapper = join(profile, "electron", readFileSync(join(ROOT, "node_modules/electron/path.txt"), "utf8"));
    mkdirSync(dirname(wrapper), { recursive: true });
    writeFileSync(wrapper, `#!/bin/sh\nexec '${electron}' "$@" --agent-api\n`);
    chmodSync(wrapper, 0o755);
    const log = openSync(join(out, rig ? "app.log" : "app-no-rig.log"), "w");
    child = spawn("npm", ["run", "dev", "--", "--port", "5290", "--strictPort"], {
      cwd: join(ROOT, "app"), detached: true, stdio: ["ignore", log, log],
      env: { ...process.env, FOVEA_DATA_PATH: profile, FOVEA_DATA_PATH_RIG: rig ? "1" : "", FOVEA_BACKGROUND: "1", ELECTRON_OVERRIDE_DIST_PATH: join(profile, "electron") },
    });
    const file = join(profile, "agent-connection.json");
    for (let k = 0; !existsSync(file); k++) { if (k > 240) throw new Error("No agent connection in 60 s: see the app's log"); await sleep(250); }
    connect(file);
    await sleep(4000); // the Welcome window's camera probe
    return { profile, quit, end };
  } catch (error) { await end(); throw error; }
}

let base, token;
export const connect = (file) => ({ url: base, token } = JSON.parse(readFileSync(file, "utf8")));
export async function request(method, path, body) {
  const reply = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await reply.text(), value = attempt(() => JSON.parse(text)) ?? text;
  if (!reply.ok) throw Object.assign(new Error(`${method} ${path}: ${reply.status} ${text.slice(0, 300)}`), { status: reply.status });
  return value;
}
export const live = async () => (await request("GET", "/instances")).filter(({ phase }) => phase === "live");
/** Code in the main process: only for what the API has no route for (README, "Missing"). */
export const main = (code) => request("POST", "/execute/main", { code });
/** `act` on the window `w` of an app, or of a file such as "projection". */
export const page = (id, act) => main(`const { BrowserWindow } = await import("electron");
  const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("${id}.html"));
  if (!w) throw new Error("no window of ${id}");
  ${act}`);
export const gone = async (instance, ms = 10_000) => {
  for (const t0 = performance.now(); (await live()).some(({ id }) => id === instance); await sleep(25)) if (performance.now() - t0 > ms) return false;
  return true;
};
/** How a process ended, by the main process's own record; with `swept`, once the janitor has reported too. */
export async function exitOf(instance, { swept = false } = {}) {
  for (let k = 0; ; k++) {
    const exit = (await main("return api.instanceExits()")).recent.findLast((past) => past.instance === instance);
    if (k > 100 || exit && (!swept || exit.swept !== undefined)) return exit;
    await sleep(100);
  }
}
/** Code for `execute`: the live objects of a class of the core, which no session shows, as `found`. */
export const liveObjects = (name) => `const { createRequire } = process.getBuiltinModule("node:module"), { Session } = process.getBuiltinModule("node:inspector");
  const inspector = new Session(); inspector.connect();
  const post = (method, params) => new Promise((done, failed) => inspector.post(method, params, (error, reply) => error ? failed(new Error(JSON.stringify(error))) : done(reply)));
  globalThis.sought = createRequire("${ROOT}/app/package.json")("${ROOT}/core/dist/index.cjs").${name}.prototype;
  const { result } = await post("Runtime.evaluate", { expression: "globalThis.sought" });
  const { objects } = await post("Runtime.queryObjects", { prototypeObjectId: result.objectId });
  await post("Runtime.callFunctionOn", { objectId: objects.objectId, functionDeclaration: "function () { globalThis.sought = Array.from(this); }" });
  inspector.disconnect();
  const found = globalThis.sought; delete globalThis.sought;`;
/** Whether the checkout under test has `commit`. */
export const has = (commit) => attempt(() => execFileSync("git", ["-C", ROOT, "merge-base", "--is-ancestor", commit, "HEAD"], { stdio: "ignore" }) ?? true) !== null;
/** The connector hub of the app under test, for a peer. */
export const hub = () => new URL("/connect", base.replace(/^http/, "ws")).href;
/** The largest difference between two poses, in volts. */
export const apart = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

/** One app, open and ready; one that waits for a choice is ready only after it (`chooses`). `direct`:
 *  the app before it is not closed, the launch switches. `held`: its opening is to fail, and `reason` says why. */
export async function open(id, { session = id, chooses = false, direct = false, held = false } = {}) {
  if (!direct) await close();
  const from = performance.now();
  const { instance, ready, reason } = await request("POST", `/apps/${id}/launch`, {});
  if (!held && !ready && reason && reason !== "It is still opening.") throw new Error(`${id} did not open: ${reason}`);
  const at = (name) => `/instances/${instance}/sessions/${name}`;
  const app = {
    instance, reason,
    openMs: performance.now() - from,
    since: () => performance.now() - from,
    snapshot: (name = session) => request("GET", at(name)),
    telemetry: async (name = session) => (await app.snapshot(name)).telemetry,
    /** Main's list of callable commands follows `ready` a moment later: a 409 is asked again for a second. */
    async command(name, argument, of = session) {
      for (const t0 = performance.now(); ; await sleep(50))
        try { return await request("POST", `${at(of)}/commands/${name}`, { argument, doneMs: 60_000 }); } catch (error) { if (error.status !== 409 || performance.now() - t0 > 1000) throw error; }
    },
    patchOnce: async (patch) => request("PATCH", `${at(session)}/state`, { revision: (await app.snapshot()).revision, patch }),
    async patch(patch) {
      for (let k = 0; ; k++) {
        try { return await app.patchOnce(patch); } catch (error) { if (error.status !== 409 || k > 4) throw error; }
      }
    },
    /** The milliseconds until `path` of a session's snapshot passes `test`, or null. */
    async until(path, test, ms = 5000, name = session) {
      for (const t0 = performance.now(); performance.now() - t0 < ms; await sleep(15))
        if (test(path.split(".").reduce((value, key) => value?.[key], await app.snapshot(name)))) return Math.round(performance.now() - t0);
      return null;
    },
    /** Code in the app's own process: only for what the API has no route for (README, "Missing"). */
    execute: (code) => request("POST", `/instances/${instance}/request`, { kind: "execute", code }),
    /** The modelled mirror volts: left x and y, right x and y. */
    volts: async () => { const { L, R } = (await app.telemetry()).volt; return [L.x, L.y, R.x, R.y]; },
    /** The farthest any axis was from `from` while `work` ran, in volts. */
    async moved(from, work) {
      let done = false, most = 0;
      const working = Promise.resolve(work()).finally(() => { done = true; });
      working.catch(() => {});
      while (!done) { most = Math.max(most, apart(from, await app.volts())); await sleep(10); }
      await working;
      return +Math.max(most, apart(from, await app.volts())).toFixed(3);
    },
    output: (on) => app.command(on ? "enable" : "disable", undefined, "controller"),
    motion: async () => (await app.telemetry("controller")).motion,
    /** The cameras whose pictures some node of the app has taken in. */
    cameras: async () => [...new Set(Object.entries((await app.command("perfSnapshot", undefined, "system")).workloads)
      .filter(([node, { inputs }]) => /^camera\/[^/]+\/./.test(node) && Object.values(inputs ?? {}).some(({ count }) => count > 0)).map(([node]) => node.split("/")[1]))],
  };
  if (held) return app;
  for (let seen; !(seen = await app.snapshot()).active || seen.status?.progress || (!chooses && !seen.telemetry.ready); await sleep(25)) if (app.since() > 15_000) throw new Error(`${id} is not ready after 15 s: ${JSON.stringify(seen.status)}`);
  app.readyMs = app.since();
  await app.until("telemetry.connected", Boolean, 5000, "controller");
  app.connectedAt = Date.now();
  return app;
}
/** The output off and on right after an opening and a steer at once, all in the app's process, which is faster
 *  than the calibration loads: the volts a second and a half later. */
export async function steeredEarly(id, command, argument) {
  const app = await open(id);
  await app.execute(`const controller = api.session("controller"), app = api.session("${id}");
    await controller.agentCommand("disable");
    await controller.agentCommand("enable");
    await app.agentCommand("${command}", ${JSON.stringify(argument)});`);
  await sleep(1500);
  const at = await app.volts();
  await close();
  return at;
}
/** Closes the open app, output off first, and waits until it is gone. */
export async function close() {
  for (const { id, appId } of await live()) {
    await request("POST", `/instances/${id}/sessions/controller/commands/disable`, {}).catch(() => {});
    await main(`const { BrowserWindow } = await import("electron"); for (const w of BrowserWindow.getAllWindows()) if (w.webContents.getURL().includes("${appId}.html")) w.close();`);
    for (let k = 0; (await live()).some((other) => other.id === id); k++) { if (k > 400) throw new Error(`${appId} did not close in 10 s`); await sleep(25); }
    await sleep(500);
  }
}
/** Writes what a window shows, for a row marked "eye". */
export async function picture(id, file) {
  const jpeg = await main(`const { webContents } = await import("electron"); return (await webContents.getAllWebContents().find((w) => w.getURL().includes("${id}.html")).capturePage()).toJPEG(80).toString("base64")`);
  writeFileSync(file, Buffer.from(jpeg, "base64"));
}

/** A recording's messages per topic, and every JSON message that passes `keep`. */
export async function recording(file, keep = () => false) {
  const { McapIndexedReader } = await import(createRequire(join(ROOT, "app/package.json")).resolve("@mcap/core"));
  const handle = await openFile(file), size = BigInt((await handle.stat()).size);
  const read = async (offset, length) => { const bytes = Buffer.alloc(Number(length)); await handle.read(bytes, 0, bytes.length, Number(offset)); return bytes; };
  const reader = await McapIndexedReader.Initialize({ readable: { size: async () => size, read }, decompressHandlers: {} });
  const counts = {}, kept = [], json = new Map();
  for (const channel of reader.channelsById.values()) {
    counts[channel.topic] = Number(reader.statistics?.channelMessageCounts.get(channel.id) ?? 0);
    if (channel.messageEncoding === "json") json.set(channel.id, channel.topic);
  }
  for await (const { channelId, data } of reader.readMessages({ topics: [...json.values()] })) {
    const message = JSON.parse(Buffer.from(data).toString());
    if (keep(message)) kept.push(message);
  }
  await handle.close();
  return { counts, kept };
}
/** What a recording that has just stopped held, against its live counters: one row's verdict. */
export async function recorded(app, file, s) {
  await app.command("startRecording", { path: file });
  await sleep(s * 1000);
  const streams = Object.entries((await app.telemetry()).recordingStreams ?? {});
  await app.command("stopRecording");
  const { counts } = await recording(file);
  return { ok: streams.length >= 3 && streams.every(([, { frames, dropped }]) => frames > s * 15 && dropped === 0) && Object.values(counts).some((n) => n > 0),
    detail: streams.map(([name, { frames, dropped }]) => `${name} ${frames} frames ${dropped} dropped`).join(", ") };
}
