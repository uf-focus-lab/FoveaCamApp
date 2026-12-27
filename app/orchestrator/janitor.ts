// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Hardware janitor — the single hardware-safety codebase, run in two modes:
// sweep (a utilityProcess forked when the orchestrator dies without confirming
// quiescence) and watchdog (a detached process covering main's own hard crash).
// Enforces the hardware-safety invariant: MEMS never energized and no camera
// streaming/locked after the process that armed them is gone. Every step is
// guarded by a global deadline; the exit code is nonzero when any step failed.
// spec: docs/spec/orchestration/orchestrator-runtime.md#janitor

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SweepFailure } from "@lib/hardware-alarm";
import { controller } from "@lib/orchestrator/contracts";
import type { Camera } from "core/Aravis";
import { runFree } from "./camera-trigger.js";
import { rigAllowed } from "./hardware-gate.js";

export const JANITOR_DEADLINE_MS = 8000;
const DISABLE_ATTEMPTS = 3;
const DISABLE_RETRY_MS = 200;
const VERSION_CHECK_MS = 1000;
const DISABLE_TIMEOUT_MS = 1000;
/** Camera stops are synchronous native calls; they wait this long for the
 *  MEMS step so a blocking camera cannot starve the disable exchange. */
const CAMERA_STOP_DELAY_MS = 2000;
const log = (msg: string): void => console.log(`[janitor] ${msg}`);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const warn = (msg: string, e: unknown): void => console.warn(`[janitor] ${msg}:`, messageOf(e));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface SerialPortInfo {
  path: string;
  vendorId?: string;
  productId?: string;
}

export interface MemsDevice {
  verifyVersion(): Promise<unknown>;
  disable(): Promise<void>;
  release(): void;
}

export interface MemsDeps {
  listPorts(): Promise<SerialPortInfo[]>;
  open(path: string): MemsDevice;
  sleep?(ms: number): Promise<void>;
}

/** Ports to disarm: every path an instance reported in use, plus every port
 *  matching the controller's default ids. */
export function memsPorts(ports: SerialPortInfo[], recorded: readonly string[]): string[] {
  const { vendorId, productId } = controller.state;
  const present = new Set(ports.map((p) => p.path));
  const matched = ports
    .filter((p) => p.vendorId === vendorId && p.productId === productId)
    .map((p) => p.path);
  for (const path of recorded) if (!present.has(path)) log(`recorded port ${path} is gone`);
  return [...new Set([...recorded.filter((p) => present.has(p)), ...matched])];
}

/** Settle with `promise`, or reject once `ms` passes on `wait`. */
function within<T>(promise: Promise<T>, ms: number, wait: (ms: number) => Promise<void>): Promise<T> {
  promise.catch(() => {});
  return Promise.race([
    promise,
    wait(ms).then(() => Promise.reject(new Error(`no answer in ${ms} ms`))),
  ]);
}

/** Null once disabled, else why not. */
async function disablePort(deps: MemsDeps, path: string, wait: (ms: number) => Promise<void>): Promise<string | null> {
  let last = "";
  for (let attempt = 1; attempt <= DISABLE_ATTEMPTS; attempt++) {
    let device: MemsDevice | null = null;
    try {
      device = deps.open(path);
      await within(device.verifyVersion(), VERSION_CHECK_MS, wait).then(
        () => {},
        (e) => warn(`${path}: version check failed — disabling anyway`, e),
      );
      await within(device.disable(), DISABLE_TIMEOUT_MS, wait);
      log(`MEMS disabled on ${path}`);
      return null;
    } catch (e) {
      last = messageOf(e);
      warn(`${path}: disable attempt ${attempt} failed`, e);
      if (attempt < DISABLE_ATTEMPTS) await wait(DISABLE_RETRY_MS);
    } finally {
      try { device?.release(); } catch (e) { warn(`${path}: release failed`, e); }
    }
  }
  return `controller on ${path}: ${last}`;
}

/** Send Enable=false to every candidate port in parallel, regardless of
 *  firmware version, with bounded attempts. Null when no port was left
 *  possibly enabled, else which and why. */
export async function disableMems(deps: MemsDeps, recorded: readonly string[]): Promise<string | null> {
  const wait = deps.sleep ?? sleep;
  const paths = memsPorts(await deps.listPorts(), recorded);
  if (paths.length === 0) {
    log("no MEMS controller port found — nothing to disable");
    return null;
  }
  const results = await Promise.all(paths.map((path) => disablePort(deps, path, wait)));
  return results.filter((r) => r !== null).join(", ") || null;
}

async function nativeMemsDeps(): Promise<MemsDeps> {
  const { SerialPort } = await import("serialport");
  const { Device } = await import("core/Controller");
  return {
    listPorts: () => SerialPort.list(),
    open: (path) => {
      const device = new Device(path);
      return {
        verifyVersion: () => device.verifyVersion(),
        disable: () => device.disable().then(() => undefined),
        release: () => device.close(),
      };
    },
  };
}

type StoppableCamera = Pick<Camera, "serial" | "stopAcquisition" | "release"> & Parameters<typeof runFree>[0];

function serialOf(camera: StoppableCamera): string {
  try {
    return camera.serial;
  } catch {
    return "<unknown>";
  }
}

export async function quiesceCameras(after: Promise<void>, list?: () => Promise<StoppableCamera[]>): Promise<string | null> {
  const cameras: StoppableCamera[] = await (list ? list() : (await import("core/Aravis")).Camera.list());
  if (cameras.length === 0) {
    log("no cameras found — nothing to stop");
    return null;
  }
  await after;
  const failed: string[] = [];
  const stopped: StoppableCamera[] = [];
  for (const camera of cameras) {
    try {
      // AcquisitionStop + TLParamsLocked=0 (Aravis order). Also clears the
      // lock a crashed owner left behind, which otherwise rejects the next
      // boot's config restore with USB3Vision access-denied.
      camera.stopAcquisition();
      stopped.push(camera);
      log(`camera ${serialOf(camera)}: acquisition stopped`);
    } catch (e) {
      failed.push(`camera ${serialOf(camera)}: ${messageOf(e)}`);
      warn(`camera ${serialOf(camera)}: stopAcquisition failed`, e);
    }
  }
  // So that another program gets pictures from them. One that still runs keeps its
  // trigger: without it the camera could stream.
  for (const camera of stopped) {
    try {
      runFree(camera);
    } catch (e) {
      warn(`camera ${serialOf(camera)}: trigger left on`, e);
    }
  }
  for (const camera of cameras) {
    try {
      camera.release();
    } catch (e) {
      warn(`camera ${serialOf(camera)}: release failed`, e);
    }
  }
  return failed.join(", ") || null;
}

async function run(recorded: readonly string[]): Promise<SweepFailure | null> {
  const mems = nativeMemsDeps()
    .then((deps) => disableMems(deps, recorded))
    .catch((e) => (warn("MEMS disable failed", e), messageOf(e)));
  const memsSettled = Promise.race([mems.then(() => {}), sleep(CAMERA_STOP_DELAY_MS)]);
  const cameras = quiesceCameras(memsSettled)
    .catch((e) => (warn("camera quiescence failed", e), messageOf(e)));
  const failure: SweepFailure = {};
  const [mirrors, streaming] = [await mems, await cameras];
  if (mirrors) failure.mirrors = mirrors;
  if (streaming) failure.cameras = streaming;
  return mirrors || streaming ? failure : null;
}

/** The whole hardware-safety action (both modes): disable MEMS + stop cameras,
 *  bounded by the deadline, then release the native module's per-env contexts.
 *  Null when everything confirmed; the deadline names itself. */
async function quiesceAll(recorded: readonly string[]): Promise<SweepFailure | null> {
  const deadline = new Promise<SweepFailure>((r) => {
    setTimeout(() => {
      console.error(`[janitor] deadline (${JANITOR_DEADLINE_MS}ms) hit — exiting`);
      r({ mirrors: `no answer in ${JANITOR_DEADLINE_MS} ms` });
    }, JANITOR_DEADLINE_MS).unref();
  });
  const failure = await Promise.race([run(recorded), deadline]);
  // Release the native module's per-env contexts NOW, while statics are
  // alive — leaving it to process.exit teardown runs the same hooks after
  // static mutex destruction and spams "[Cleanup] … mutex lock failed".
  try {
    const { cleanup } = await import("core");
    cleanup();
  } catch {
    // core may not have loaded at all (nothing to clean).
  }
  return failure;
}

// ---- Watchdog mode (main-crash coverage) ----------------------------------

const WATCHDOG_POLL_MS = 500;
const ORPHAN_WAIT_MS = 5000;

/** Liveness probe. `kill(pid, 0)` throws ESRCH when the pid is gone; EPERM
 *  means it exists but we can't signal it (still alive). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Stands from an exit that could not confirm the disarm until a sweep does; the
 *  next launch reports it. */
export function unreleasedMarkerPath(dataDir: string): string {
  return path.join(dataDir, "hardware-unreleased.json");
}

export function writeUnreleased(dataDir: string, failure: SweepFailure): void {
  try {
    writeFileSync(unreleasedMarkerPath(dataDir), JSON.stringify({ at: new Date().toISOString(), ...failure }));
  } catch (e) {
    warn("unreleased marker write failed", e);
  }
}

/** Null when there is none. */
export function readUnreleased(dataDir: string): SweepFailure | null {
  try {
    const { mirrors, cameras } = JSON.parse(readFileSync(unreleasedMarkerPath(dataDir), "utf8")) as SweepFailure;
    return mirrors || cameras ? { mirrors, cameras } : { mirrors: "the previous session ended without it" };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : { mirrors: "the previous session ended without it" };
  }
}

export function clearUnreleased(dataDir: string): void {
  try {
    unlinkSync(unreleasedMarkerPath(dataDir));
  } catch {
    /* none */
  }
}

/** The one-shot sweep's word to main before a nonzero exit. */
export type JanitorMessage = { type: "janitor:failed"; failure: SweepFailure };

export interface WatchdogState {
  mainPid: number;
  watchdogPid?: number;
  orchestratorPids: number[];
  serialPaths: string[];
}

/** Only `absent` means main stood the watchdog down; an unreadable file is a
 *  write in progress or damage, and keeps the guard armed. */
export type StateRead =
  | { kind: "absent" }
  | { kind: "unreadable" }
  | { kind: "present"; state: WatchdogState };

export function readState(statePath: string): StateRead {
  let text: string;
  try {
    text = readFileSync(statePath, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
  try {
    const state = JSON.parse(text) as Partial<WatchdogState>;
    if (typeof state.mainPid !== "number") return { kind: "unreadable" };
    return {
      kind: "present",
      state: {
        mainPid: state.mainPid,
        watchdogPid: state.watchdogPid,
        orchestratorPids: Array.isArray(state.orchestratorPids) ? state.orchestratorPids : [],
        serialPaths: Array.isArray(state.serialPaths) ? state.serialPaths : [],
      },
    };
  } catch {
    return { kind: "unreadable" };
  }
}

export interface WatchdogDeps {
  statePath: string;
  mainPid: number;
  readState(path: string): StateRead;
  pidAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  waitForOrphanGone(pid: number): Promise<void>;
  quiesce(serialPaths: readonly string[]): Promise<SweepFailure | null>;
  removeState(path: string): void;
  markUnreleased(failure: SweepFailure): void;
  clearUnreleased(): void;
}

/** Poll until main stands down (state file absent) or dies with the file in
 *  place. The last readable state is what a crash is quiesced against. */
export async function runWatchdog(d: WatchdogDeps): Promise<"stood-down" | "quiesced" | "failed"> {
  let last: WatchdogState | null = null;
  for (;;) {
    const read = d.readState(d.statePath);
    if (read.kind === "absent") {
      log("watchdog stand-down (state file gone) — exiting");
      return "stood-down";
    }
    if (read.kind === "present") last = read.state;
    if (!d.pidAlive(d.mainPid)) {
      // Main deletes the file just before it exits; the delete may land after
      // the dead pid is observed.
      await d.sleep(200);
      const again = d.readState(d.statePath);
      if (again.kind === "absent") {
        log("watchdog: main exited cleanly — exiting");
        return "stood-down";
      }
      if (again.kind === "present") last = again.state;
      log("watchdog: main died with the state file present — enforcing quiescence");
      for (const pid of last?.orchestratorPids ?? []) await d.waitForOrphanGone(pid);
      const failure = await d.quiesce(last?.serialPaths ?? []);
      if (failure) d.markUnreleased(failure);
      else d.clearUnreleased();
      d.removeState(d.statePath);
      log(`watchdog quiescence ${failure ? "FAILED" : "complete"}`);
      return failure ? "failed" : "quiesced";
    }
    await d.sleep(WATCHDOG_POLL_MS);
  }
}

/** Wait for the orphaned orchestrator to be reaped so its per-process device
 *  claims free; force-kill it if it lingers past the deadline. */
async function waitForOrphanGone(pid: number): Promise<void> {
  const start = Date.now();
  while (pidAlive(pid) && Date.now() - start < ORPHAN_WAIT_MS) await sleep(200);
  if (pidAlive(pid)) {
    log(`orphaned orchestrator ${pid} still alive past ${ORPHAN_WAIT_MS}ms — killing`);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    await sleep(500); // let the OS release its device handles
  }
}

function recordedSerialPaths(): string[] {
  try {
    const parsed = JSON.parse(process.env.FOVEA_JANITOR_SERIAL ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

async function main(mode: string): Promise<boolean> {
  // Trace a native crash in the janitor itself — the last line of
  // hardware-quiescence defense — before it dies.
  (await import("core")).installCrashHandler();
  // Without the right to the rig this run armed nothing, and what is armed is not its own.
  const quiesce = rigAllowed() ? quiesceAll : async () => null;
  if (mode !== "watchdog") {
    const failure = await quiesce(recordedSerialPaths());
    log(failure ? "FAILED" : "done");
    if (failure) process.parentPort?.postMessage({ type: "janitor:failed", failure } satisfies JanitorMessage);
    return !failure;
  }
  const statePath = process.env.FOVEA_WATCHDOG_STATE;
  const mainPid = Number(process.env.FOVEA_MAIN_PID);
  if (!statePath || !Number.isFinite(mainPid)) {
    console.error("[janitor] watchdog: missing FOVEA_WATCHDOG_STATE / FOVEA_MAIN_PID");
    return false;
  }
  // A dev restart signals every child of main, detached or not; the watchdog
  // ends only when the state file goes or main dies.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {});
  log(`watchdog armed (main pid ${mainPid})`);
  const outcome = await runWatchdog({
    statePath,
    mainPid,
    readState,
    pidAlive,
    sleep,
    waitForOrphanGone,
    quiesce,
    removeState: (file) => {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        /* best-effort */
      }
    },
    markUnreleased: (failure) => process.env.FOVEA_DATA_PATH && writeUnreleased(process.env.FOVEA_DATA_PATH, failure),
    clearUnreleased: () => process.env.FOVEA_DATA_PATH && clearUnreleased(process.env.FOVEA_DATA_PATH),
  });
  return outcome !== "failed";
}

const mode = process.env.FOVEA_JANITOR_MODE;
if (mode) void main(mode).then((ok) => process.exit(ok ? 0 : 1), () => process.exit(1));
