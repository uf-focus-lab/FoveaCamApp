// The production orchestrator bundle in one node process:
// Aravis's fake camera under three serials, the firmware simulator as the controller, and
// this file as MAIN and as every app window. Prints one JSON line per app visit.
// Run by ../visit-leaks.mjs. spec: docs/spec/orchestration/sessions.md#visit

import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Aravis, Graph, Pipe, Testing } from "core";
import { getCameraKey } from "@lib/camera-config";
import { makeMat } from "@lib/mat";
import type { AgentOperation } from "@lib/agent/types";
import type { InstanceToMain, MainToInstance } from "@lib/orchestrator/instance-messages";
import type { PipeAdvert } from "@lib/orchestrator/pipe-contract";
import { Channel, topic, type SessionSeed, type StatePatch } from "@lib/orchestrator/protocol";
import { createStoreAuthority } from "@lib/store-authority";
import { DEFAULT_LIVE_SETTINGS } from "@modules/calibrate-dynamics/study";
import { isStoreClientMessage } from "@lib/store-client";
import { APP_REGISTRY, type AppId } from "@lib/windows";
import * as fsStore from "@orchestrator/store";
import { StoreMain } from "../../electron/store-main";
import { Sim } from "../../../core/test/support/sim";

const { BUNDLE = "", FOVEA_APP = "", PICTURE_MS = "4000", BRIEF = "", NO_CONTROLLER = "", FOUND = "" } = process.env;
const app = APP_REGISTRY[FOVEA_APP as AppId].session!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = (row: object) => console.log(`@${JSON.stringify(row, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);

// ---- nothing of a real rig is within reach ------------------------------------------

Testing.enableFakeCamera();
const { Camera } = Aravis;
type Cam = InstanceType<typeof Camera>;
const SERIAL = { L: "FAKE-L", C: "FAKE-C", R: "FAKE-R" } as const;
const openFake = Camera.list.bind(Camera);
/** Foveas found armed and still so: the fake camera would go on with its pictures. */
const stranded = new Set<string>();
/** What Aravis's fake camera lacks: its lines, exposure modes and automatic modes are held
 *  here, and a camera waiting for a line goes on by itself. */
function withRigFeatures(camera: Cam, serial: string): Cam {
  const armed = FOUND === "refusing" ? serial === "FAKE-R" : FOUND && FOUND !== "held" && serial !== "FAKE-C";
  const stuck = armed && FOUND !== "armed";
  const held: Record<string, string> = { ExposureMode: "Timed", LineSelector: "Line2", LineMode: "Input", LineSource: "Off", LineInverter: "false", TriggerActivation: "RisingEdge", TriggerOverlap: "Off" };
  const native = { get: camera.getFeature.bind(camera), set: camera.setFeature.bind(camera) };
  if (armed) {
    Object.assign(held, { ExposureMode: "TriggerWidth", TriggerActivation: "LevelHigh", TriggerOverlap: "ReadOut", LineMode: "Output", LineSource: "ExposureActive" });
    native.set("TriggerMode", "On");
    stranded.add(serial);
  }
  const clearTriggers = camera.clearTriggers.bind(camera);
  /** As a Blackfly S has it. */
  const mayRunFree = () => { if (held.ExposureMode === "TriggerWidth") throw new Error("TriggerMode is locked"); };
  const own = (value: unknown) => ({ value, writable: true });
  return Object.defineProperties(camera, {
    serial: own(serial), exposure_auto: own("Off"), gain_auto: own("Off"), exposure_mode: own("Timed"), trigger_source_options: own(["Line0", "Line2", "Line3", "Software"]),
    getExposureMode: own(() => held.ExposureMode), setExposureMode: own((mode: string) => { if (stuck) return false; held.ExposureMode = mode; return true; }),
    clearTriggers: own(() => { mayRunFree(); clearTriggers(); stranded.delete(serial); }),
    getFeature: own((name: string) => held[name] ?? native.get(name)), setFeature: own((name: string, v: string) => { if (name === "TriggerMode" && v === "Off") mayRunFree(); if (name in held) { if (!(name === "ExposureMode" && stuck)) held[name] = v; } else native.set(name, v); }),
    getFeatureBool: own((name: string) => held[name] === "true"), setFeatureBool: own((name: string, v: boolean) => { held[name] = String(v); }),
    setTrigger: own(() => {}),
  });
}
const opens: Record<string, number> = {};
/** Every fake handle is the same device: `serial` tells them apart. */
Camera.devices = async () => Object.values(SERIAL).map((serial) => ({ id: `Fake-${serial}`, serial }));
Camera.open = async (id) => {
  const serial = id.slice("Fake-".length);
  if (FOUND === "held" && serial === "FAKE-R") throw new Error("[Aravis] arv_camera_new: Failed to claim USB control interface to 'Fake-R': LIBUSB_ERROR_BUSY");
  const [camera, ...others] = await openFake();
  if (!camera || others.length || camera.vendor !== "Aravis") throw new Error("The rig is within reach: refused");
  opens[serial] = (opens[serial] ?? 0) + 1;
  return withRigFeatures(camera, serial);
};
Camera.list = async () => { throw new Error("An app opens the cameras it needs, not all of them"); };
const sim = NO_CONTROLLER ? null : new Sim(["--loop-us", "250"]);
const pty = (await sim?.pty()) ?? null;
/** The driver enable pin as the firmware drives it: whether the mirrors are powered. */
let powered = false;
const ENABLE_PIN = 6;
if (sim) createInterface({ input: sim.proc.stdout }).on("line", (line) => { if (line.startsWith(`pin ${ENABLE_PIN} `)) powered = line.endsWith("1"); });
const { SerialPort } = createRequire(import.meta.url)("serialport") as typeof import("serialport");
SerialPort.list = async () => (pty ? [{ path: pty, vendorId: "16c0", productId: "0483" }] : []) as never;

// ---- the store: three roles and a linear calibration --------------------------------

const authority = createStoreAuthority(fsStore);
const key = (serial: string) => getCameraKey({ vendor: "Aravis", model: "Fake", serial } as Cam);
{
  const [probe] = await openFake();
  if (key("x") !== getCameraKey({ vendor: probe!.vendor, model: probe!.model, serial: "x" } as Cam)) throw new Error("Not the fake camera");
  probe!.release();
}
const put = (path: string[], value: unknown) => authority.patch(path, [{ replace: value }]);
const quad = (side: number, x = 256, y = 256) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => ({ x: x + (a! * side) / 2, y: y + (b! * side) / 2 }));
const poses = [-60, -30, 0, 30, 60].flatMap((x) => [-60, -30, 0, 30, 60].map((y) => ({ x, y })));
for (const [role, serial] of Object.entries(SERIAL)) {
  await put(["cameras", key(serial)], { role });
  await put(["calibrate-intrinsic", key(serial)], {
    sensor_size: { width: 512, height: 512 }, date: new Date(0), rms: 0.1,
    camera_matrix: makeMat(Float64Array.of(1000, 0, 256, 0, 1000, 256, 0, 0, 1), [3, 3]),
    dist_coeffs: makeMat(new Float64Array(5), [1, 5]), rvecs: [], tvecs: [],
  });
  if (role !== "C")
    await put(["calibrate-extrinsic", key(serial)], poses.map((voltage) => {
      const angle = { x: voltage.x * 2e-3, y: voltage.y * 2e-3 };
      return { voltage, angle, img_points: quad(200), wide_img_points: quad(25, 256 + 1000 * angle.x, 256 + 1000 * angle.y),
        obj_points: quad(1, 0, 0).map((p) => ({ ...p, z: 0 })) };
    }));
}

// ---- MAIN ------------------------------------------------------------------------------

const store = new StoreMain(() => {});
const parent = Object.assign(new EventEmitter(), { postMessage: (message: InstanceToMain) => void fromHost(structuredClone(message)) });
const toHost = (message: MainToInstance, ports: unknown[] = []) => setImmediate(() => parent.emit("message", { data: structuredClone(message), ports }));
const served = store.attachProcess((message) => toHost(message));
const asked = new Map<number, (message: any) => void>();
let ids = 0, quiesced = false, ending = false, busy: string | null = null;
const events: string[] = [];
function fromHost(message: InstanceToMain): void {
  if (isStoreClientMessage(message)) return served.handleMessage(message);
  if (message.type === "agent:result") return void asked.get(message.id)?.(message);
  if (message.type === "quiesced") quiesced = true;
  if (message.type === "busy") busy = message.reason;
  if (message.type === "teardown" && message.event.at === "begin") ending = true;
  if (message.type === "teardown" && message.event.at === "done") events.push(`${message.event.step} ${message.event.outcome} ${message.event.ms} ms`);
}
const ask = <T>(build: (id: number) => MainToInstance) => new Promise<T>((resolve) => {
  const id = ++ids;
  asked.set(id, (message) => { asked.delete(id); resolve(message); });
  toHost(build(id));
});
const agent = async (operation: AgentOperation) => {
  const result = await ask<{ ok: boolean; value: any; error?: { message: string } }>((id) => ({ type: "agent:request", id, operation }));
  if (!result.ok) throw new Error(result.error?.message);
  return result.value;
};

// ---- an app window -------------------------------------------------------------------

class Port extends EventEmitter {
  peer!: Port;
  closed = false;
  start() {}
  postMessage(data: unknown) { const copy = structuredClone(data); setImmediate(() => this.peer.emit("message", { data: copy })); }
  close() {
    if (this.closed) return;
    this.closed = this.peer.closed = true;
    setImmediate(() => { this.emit("close"); this.peer.emit("close"); });
  }
}
const portPair = () => { const a = new Port(), b = new Port(); a.peer = b; b.peer = a; return [a, b] as const; };

let windows = 0;
function openWindow(session: string) {
  const windowId = `visit-${++windows}`, [mine, theirs] = portPair(), [rings] = portPair();
  toHost({ type: "channel:connect", windowId, caller: { class: "app", app: FOVEA_APP } }, [theirs, rings]);
  const channel = new Channel({ post: (d) => mine.postMessage(d), onMessage: (cb) => mine.on("message", (e) => cb(e.data)), close: () => mine.close() });
  const state: Record<string, any> = {}, telemetry: Record<string, any> = {};
  const status: Record<string, any> = {}, errors: string[] = [];
  let pipes: Record<string, PipeAdvert> = {};
  for (const name of [session, "pipes", "controller", "system"]) {
    const own = name === session;
    const patch = ({ key, value }: StatePatch) => { if (own) state[key] = value; if (name === "pipes" && key === "pipes") pipes = value as typeof pipes; };
    channel.on(topic.seed(name, 1), (seed: SessionSeed) => { seed.state.forEach(patch); if (own) { Object.assign(telemetry, seed.telemetry); Object.assign(status, seed.status); } });
    channel.on(topic.state(name), patch);
    if (own) channel.on(topic.telemetry(name), (t: object) => void Object.assign(telemetry, t));
    if (own) channel.on(topic.status(name), (t: object) => void Object.assign(status, t));
    channel.emit(topic.subscribe, { name, scope: 1 });
  }
  channel.on(topic.error, ({ scope, message }: { scope: string; message: string }) => void errors.push(`${scope}: ${message}`));
  return {
    state, telemetry, status, errors, pipes: () => pipes,
    command: (name: string, arg?: unknown, of = session): Promise<any> => channel.request(topic.command(of, name), arg),
    set: (name: string, value: unknown) => channel.request(topic.patch(session), { set: { [name]: value } }),
    detach: () => mine.close(),
    close: () => { mine.close(); toHost({ type: "window:closed", windowId }); },
  };
}
type AppWindow = ReturnType<typeof openWindow>;

const until = async (done: () => boolean, ms: number) => {
  const from = performance.now();
  while (!done() && performance.now() - from < ms) await sleep(2);
  return done() ? performance.now() - from : null;
};
const tolerate = (work: Promise<unknown>) => work.then((v) => (v === undefined ? "ok" : JSON.stringify(v)?.slice(0, 120)), (e) => `refused: ${String(e?.message ?? e).split("\n")[0]!.slice(0, 120)}`);

/** What an operator does in the app, beyond opening it. */
const USE: Record<string, (w: AppWindow) => Promise<unknown>[]> = {
  "manual-control": (w) => [
    tolerate(w.command("steer", { mode: "angle", value: { x: 0.01, y: 0.01 } })),
    tolerate((async () => {
      const started = await w.command("startRecording", { path: join(process.env.FOVEA_DATA_PATH!, "clip") });
      await sleep(300);
      return { started, stopped: await w.command("stopRecording") };
    })()),
  ],
  "mirror-link": (w) => [tolerate((async () => ({ verge: await w.command("startVergence"), scan: (await sleep(300), await w.command("startScan")), why: JSON.stringify(w.telemetry.scan_blocked), flown: await sleep(300) }))())],
  "disparity-scope": (w) => [tolerate((async () => {
    for (const phase of ["down", "move", "up"]) await w.command("pointer", { p: { x: 250, y: 250 }, buttons: phase === "up" ? 0 : 1, phase });
  })())],
  "split-tracking": (w) => ["L", "R"].map((eye) => tolerate(w.command("armCenter", { eye }))),
  "calibrate-dynamics": (w) => [tolerate((async () => {
    await until(() => w.telemetry.blocked === null, 6000);
    await w.command("prepare", DEFAULT_LIVE_SETTINGS);
    await until(() => w.telemetry.phase === "fault" || Graph.report().some((row) => row.epoch), 4000);
    await sleep(500);
    return w.telemetry.message ?? w.telemetry.phase;
  })())],
  "multi-fovea": (w) => [tolerate((async () => {
    const started = await w.command("startRolling", { targets: [
      { id: "a", label: "a", enabled: true, eyes: "stereo", distanceMm: null, location: { kind: "fixed", angle: { x: 0.02, y: 0 } }, program: { kind: "object", exposureUs: 2000 } },
      { id: "b", label: "b", enabled: true, eyes: "stereo", distanceMm: null, location: { kind: "fixed", angle: { x: -0.02, y: 0 } }, program: { kind: "object", exposureUs: 2000 } },
    ] });
    await sleep(400);
    return started;
  })())],
  "calibrate-extrinsic": (w) => [tolerate(w.command("setStep", { step: "PRV" }))],
};
const OPEN: Record<string, (w: AppWindow) => void> = {
  "manage-cameras": (w) => void tolerate(w.command("refresh")),
  liveview: (w) => w.set("serial", SERIAL.C),
  "calibrate-intrinsic": (w) => void tolerate(w.command("select", { serial: SERIAL.C })),
};
// ---- what is left behind ----------------------------------------------------------------

const tally = (names: string[]) => names.reduce<Record<string, number>>((all, name) => ({ ...all, [name || "(unnamed)"]: (all[name || "(unnamed)"] ?? 0) + 1 }), {});
const listing = (command: string, args: string[]) => { try { return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
const openRings = () => listing("/usr/sbin/lsof", ["-p", String(process.pid)]).split("\n").filter((line) => /PSXSHM/.test(line)).length;
/** RSS less what malloc keeps of freed blocks. */
function malloc() {
  const text = listing("/usr/bin/vmmap", ["--summary", String(process.pid)]);
  const mb = (v = "0K") => Number.parseFloat(v) * ({ K: 1e-3, M: 1, G: 1e3 }[v.at(-1)!] ?? 0);
  return mb(text.split("\n").find((line) => /^DefaultMallocZone_\S+/.test(line))?.replace(/^DefaultMallocZone_\S+/, "").trim().split(/\s+/)[5]);
}
function resources(deep: boolean) {
  if (sim) sim.lines.length = 0; // it keeps every line the firmware prints
  (globalThis as { gc?: () => void }).gc?.();
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return {
    graph: Graph.report().filter((row) => row.epoch).map((row) => row.id), drawn: Graph.report().filter((row) => !row.epoch).map((row) => row.id),
    pipes: Pipe.list().map(({ id }) => id), threads: tally(Testing.threadNames()), files: readdirSync("/dev/fd").length,
    js: tally(process.getActiveResourcesInfo()), rss: rss / 1e6, heap: heapUsed / 1e6, external: external / 1e6, buffers: arrayBuffers / 1e6,
    ...(deep ? { shm: openRings(), malloc: malloc() } : {}),
  };
}
/** The share of one CPU, and the turns of the JS loop per second, with nothing open. */
async function idling(ms: number) {
  const cpu = process.cpuUsage(), loop = performance.eventLoopUtilization();
  await sleep(ms);
  const { user, system } = process.cpuUsage(cpu);
  return { cpu: (user + system) / 1000 / ms, loop: performance.eventLoopUtilization(loop).utilization };
}
const snapshots = async () => Object.fromEntries((await agent({ kind: "sessions" }) as { name: string }[]).map((s) => [s.name, s]));

// ---- the visit ----------------------------------------------------------------------------

process.parentPort = parent as never;
// As MAIN has them from the Welcome window's probe.
process.env.FOVEA_CAMERA_IDENTITIES = JSON.stringify(Object.fromEntries(Object.values(SERIAL).map((serial) => [`Fake-${serial}`, { vendor: "Aravis", model: "Fake", serial }])));
await import(BUNDLE);
toHost({ type: "hardware-clear" });
await sleep(300);
const atBoot = await idling(500);
const first = await snapshots();
out({ at: "boot", app, sessions: Object.keys(first), idling: atBoot, ...resources(true) });

{
  const opened = performance.now(), since = () => performance.now() - opened;
  let w = openWindow(app);
  const connected = await tolerate(w.command("connect", undefined, "controller")), enabled = await tolerate(w.command("enable", undefined, "controller"));
  OPEN[app]?.(w);
  const held = new Set<string>();
  /** Reads every ring the app offers, as its views would: a picture from each camera behind them. */
  const look = () => {
    for (const id of Object.keys(w.pipes())) if (!held.has(id)) { held.add(id); void tolerate(w.command("connectPipe", { pipeId: id, maxHz: 60 }, "pipes")); }
    const shown = Graph.report().filter((row) => held.has(row.id) && (row.pipe?.bytesTotal ?? 0) > 0);
    const asked = Object.values(SERIAL).filter((serial) => [...held].some((id) => id.includes(serial)));
    return shown.length > 0 && asked.every((serial) => !stranded.has(serial) && shown.some(({ id }) => id.includes(serial)));
  };
  const picture = app === "calibrate-dynamics" || (await until(look, Number(PICTURE_MS))) === null ? null : since();
  const spun = (await until(() => !w.status.progress, 6000)) === null ? `stuck at ${w.status.progress?.find((p: any) => p.state === "active")?.label}` : since();
  const used = await Promise.all((!NO_CONTROLLER && USE[app]?.(w)) || []);
  await sleep(BRIEF ? 0 : 250);
  const kinds = [...new Set(Graph.report().map((row) => row.kind))].sort();
  const running = Graph.report().filter((row) => row.epoch).length, seen = Object.keys(w.pipes()).length;

  // A reload is the same window detaching and attaching: the visit goes on.
  const epochs = () => new Map(Graph.report().filter((row) => row.epoch).map(({ id, epoch }) => [id, epoch]));
  const before = epochs(), opensBefore = JSON.stringify(opens), poweredBefore = powered;
  w.detach();
  await sleep(100);
  const during = epochs(), dark = powered;
  w = openWindow(app);
  await sleep(100);
  const now = epochs();
  const reload = {
    restarted: [...before].filter(([id, epoch]) => now.has(id) && now.get(id) !== epoch).map(([id]) => id),
    gone: [...before.keys()].filter((id) => !during.has(id)), opens: JSON.stringify(opens) === opensBefore, lostPower: poweredBefore && !(dark && powered),
    seen: Object.keys(w.pipes()).length === seen,
  };

  const listed = w.telemetry.list?.map(({ serial }: { serial: string }) => serial); // gone with the visit
  const from = performance.now();
  // A switch: the app ends unless it is busy, and its window goes once it is ending.
  const said = [...w.errors]; // what a session says of the mirrors going off reaches no window
  toHost({ type: "shutdown", unlessBusy: true });
  await until(() => ending || busy !== null, 12_000);
  w.close();
  await until(() => quiesced || busy !== null, 12_000);
  const disarmed = events.some((step) => step.startsWith("mirrors disarmed"));
  const drained = performance.now() - from;
  // Cameras closing block this loop: a pin line the firmware wrote before its answer may wait unread. A pin
  // that falls late but within that block passes here; test/fw-safety.cpp asserts that it falls before the answer.
  for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
  const left = powered;
  // The controller session publishes twice a second.
  await sleep(BRIEF ? 120 : 620);
  const after = await agent({ kind: "snapshot", session: "controller" });
  const row = resources(!BRIEF);
  out({ at: "visit", app, reload, picture, spun, running, kinds, seen, drained, opens: { ...opens }, drain: quiesced && events.some((step) => step.startsWith("sessions drained")) ? "ok" : busy ?? events, disarmed, powered: left, poweredAfter: powered, connected, enabled, used,
    owners: after.telemetry.motion?.lanes.map((l: any) => `${l.state}/${l.owner}`), listed, blocked: w.telemetry.scan_blocked ?? w.telemetry.blocked, errors: [...new Set(said)], status: w.status.error, ...row });
  if (!BRIEF) out({ at: "idling", app, ...await idling(500) });
}

const last = await snapshots();
const residue: Record<string, unknown> = {};
for (const part of ["state", "telemetry", "status"] as const)
  for (const [name, value] of Object.entries((last[app] as any)[part]))
    if (JSON.stringify(value) !== JSON.stringify((first[app] as any)[part][name])) residue[`${part}.${name}`] = JSON.stringify(value)?.slice(0, 160);
out({ at: "residue", app, residue });
await sleep(200);
out({ at: "end", app, quiesced, teardown: events, ...resources(true) });
process.emit("SIGTERM");
await sleep(300);
process.exit(quiesced ? 0 : 1);
