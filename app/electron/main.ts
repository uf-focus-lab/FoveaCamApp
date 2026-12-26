// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MAIN composition: process setup, the config store, and the order of startup and
// shutdown. Each responsibility lives in its own module.

import { app, BrowserWindow, crashReporter, dialog, net, session, shell, type WebContents } from "electron";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateWritablePath } from "@lib/util/fs";
import { withoutAgentCliOptions } from "./agent-integration";
import { installAppMenu } from "./app-menu";
import { POPUP_DOCUMENT } from "./connector-popup";
import { createHardwareSafety } from "./hardware-safety";
import { createInstances, type KnownWindow } from "./instances";
import { handle, handleFrom, pushTo } from "./ipc";
import { profileOf } from "./profile";
import { createServices } from "./services";
import { createShutdown } from "./shutdown";
import { writablePath } from "./store-access";
import { StoreMain } from "./store-main";
import { migrateStoreOnBoot } from "./store-migrate";
import { createTeleCanvasService } from "./telecanvas-service";
import { createUpdateCheck } from "./update-check";
import { createViewers } from "./viewers";
import { confineSession } from "./window-isolation";
import { consumeManifest, planFromManifest, saveManifest } from "./window-manifest";
import { createWindows } from "./windows";
import { onCorrupt as onCorruptStore, storeFile } from "../orchestrator/store.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const profile = profileOf(process.env, app.isPackaged);
if (profile.redirected) app.setPath("userData", profile.redirected);
const DATA = app.getPath("userData");
// MAIN's own store authority and every child read both from the environment.
process.env.FOVEA_DATA_PATH = DATA;
process.env.FOVEA_NO_RIG = profile.rig ? "" : "1";

// .dist/electron holds main, orchestrator and preloads; .dist/renderer the window entries.
const DIST = path.join(DIR, "..");
process.env.APP_ROOT = path.join(DIR, "../..");

export const MAIN_DIST = path.join(DIST, "electron");
export const RENDERER_DIST = path.join(DIST, "renderer");
export const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
const IS_DEV = !!VITE_DEV_SERVER_URL;

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, "public")
  : RENDERER_DIST;

// Application name for Windows 10+ notifications.
if (process.platform === "win32") app.setAppUserModelId(app.getName());

// Skia Graphite dies under the sustained many-canvas putImageData load (GPU process
// exit_code=5); Ganesh carries it. Must be set before app ready.
app.commandLine.appendSwitch("disable-features", "SkiaGraphite");

// Local-only minidumps for native faults in the utility processes; set before any fork.
// spec: docs/spec/application/windows.md#crash-diagnostics
const CRASH_DUMPS_DIR = path.join(DATA, "crash-dumps");
const CRASH_LOGS_DIR = path.join(DATA, "crash-logs");
try {
  app.setPath("crashDumps", CRASH_DUMPS_DIR);
} catch (e) {
  console.warn("[crash] setPath(crashDumps) failed:", e);
}
crashReporter.start({
  uploadToServer: false,
  submitURL: undefined,
  productName: "FoveaCam",
  ignoreSystemCrashHandler: false,
  compress: false,
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const preload = {
  renderer: path.join(DIR, "preload-renderer.cjs"),
  sandboxed: path.join(DIR, "preload-sandboxed.cjs"),
  viewer: path.join(DIR, "preload-viewer.cjs"),
};

// ---- Config store: MAIN is the single authority --------------------------
// spec: docs/spec/application/windows.md#config-store
const storeMain = new StoreMain((wc, path, value) => pushTo(wc, "store:changed", path, value));
onCorruptStore((file, movedTo) => {
  void dialog.showMessageBox({
    type: "warning",
    title: "Unreadable settings file",
    message: `${path.basename(file)} could not be read and was set aside.`,
    detail: movedTo,
  });
});
/** Main's own documents have their own channels; no window reads or writes them as a store document. */
const MAIN_DOCUMENTS = new Set(["connector", POPUP_DOCUMENT, "telecanvas-displays"]);
function windowPath(path: string[]): string[] {
  if (MAIN_DOCUMENTS.has(path[0]!)) throw new Error(`No window may open the ${path[0]} document.`);
  return path;
}
const writable = ({ sender }: Electron.IpcMainInvokeEvent, path: string[]) =>
  windowPath(writablePath(windowBySender.get(sender.id)?.caller.class, path));
handleFrom("store:read", (e, path, fallback) => storeMain.read(e.sender, windowPath(path), fallback));
handle("store:read-once", (path, fallback) => storeMain.readOnce(windowPath(path), fallback));
handleFrom("store:patch", (e, path, ops) => storeMain.patch(e.sender, writable(e, path), ops));
handleFrom("store:clear", (e, path) => storeMain.clear(e.sender, writable(e, path)));
handle("store:list", (path) => storeMain.list(path));
// Calibration records are never hard-deleted: the file goes to the OS trash first.
handleFrom("store:trash", async (e, storePath) => {
  const file = storeFile(writable(e, storePath));
  if (existsSync(file)) {
    try {
      await shell.trashItem(file);
    } catch (error) {
      console.error(`[store] trashItem failed for ${file}: ${error}`);
    }
  }
  await storeMain.clear(e.sender, storePath);
});

// The renderer never names a path: the file is whatever the user picked.
const JSON_FILTERS = [{ name: "JSON", extensions: ["json"] }];
handleFrom("dialog:export-json", async (e, defaultName, text) => {
  const owner = BrowserWindow.fromWebContents(e.sender);
  const options: Electron.SaveDialogOptions = { defaultPath: `${defaultName}.json`, filters: JSON_FILTERS };
  const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return false;
  const file = result.filePath.endsWith(".json") ? result.filePath : `${result.filePath}.json`;
  await writeFile(file, text, "utf8");
  return true;
});
handleFrom("dialog:import-json", async (e) => {
  const owner = BrowserWindow.fromWebContents(e.sender);
  const options: Electron.OpenDialogOptions = { properties: ["openFile"], filters: JSON_FILTERS };
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  const file = result.canceled ? undefined : result.filePaths[0];
  return file ? readFile(file, "utf8") : null;
});

// ---- Paths and files an isolated renderer cannot reach ---------------------
handle("save-path:resolve", (...segments) => path.resolve(...segments));
handle("fs:exists", (p) => existsSync(p));
handle("fs:validate-writable", (p) => validateWritablePath(p));
const inside = (file: string, ...folders: string[]) =>
  folders.some((folder) => path.resolve(file).startsWith(folder + path.sep));
const PERF_SNAPSHOTS = path.join(DATA, "perf-snapshots");
handle("perf-snapshot:write", async (content) => {
  await mkdir(PERF_SNAPSHOTS, { recursive: true });
  const file = path.join(PERF_SNAPSHOTS, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(file, content);
  console.log(`[perf] snapshot written: ${file}`);
  return file;
});
handle("perf-snapshot:open-folder", async () => {
  await mkdir(PERF_SNAPSHOTS, { recursive: true });
  const err = await shell.openPath(PERF_SNAPSHOTS);
  if (err) console.error(`[perf] openPath failed for ${PERF_SNAPSHOTS}: ${err}`);
  return PERF_SNAPSHOTS;
});
handle("perf-snapshot:reveal", (file) => {
  if (inside(file, PERF_SNAPSHOTS)) shell.showItemInFolder(file);
});
handle("crash:reveal", (file) => {
  if (inside(file, CRASH_LOGS_DIR, CRASH_DUMPS_DIR) && existsSync(file)) shell.showItemInFolder(file);
});

void app.whenReady().then(() => confineSession(session.defaultSession, net, RENDERER_DIST));

// ---- Composition -----------------------------------------------------------
let shuttingDown = false;
let quitReady = false;
const windowBySender = new Map<number, KnownWindow>();
const webContentsByWindowId = new Map<string, WebContents>();

const hardware = createHardwareSafety({
  dir: DIR,
  data: DATA,
  serialPaths: () => instances.registry.serialPaths(),
  livePids: () => instances.registry.livePids(),
  shuttingDown: () => shuttingDown,
  sweepEnded: () => instances.registry.tryGrantHardware(),
  confirmedByRetry: () => instances.registry.confirmReleased(),
});
const services = createServices({
  data: DATA,
  isDev: IS_DEV,
  storeMain,
  registry: () => instances.registry,
  manager: () => windows.manager,
  instanceExits: () => instances.exits(),
  webContentsByWindowId,
});
const instances: ReturnType<typeof createInstances> = createInstances({
  dir: DIR,
  data: DATA,
  crashDumpsDir: CRASH_DUMPS_DIR,
  crashLogsDir: CRASH_LOGS_DIR,
  storeMain,
  agentRequests: services.agentRequests,
  connector: services.connector,
  hardware,
  windowBySender,
  webContentsByWindowId,
  openViewer: (file) => void windows.manager.open("viewer", { path: file }),
});
const { registry } = instances;
handle("app-session:active", () => registry.hardwareAlive());
handle("probe:cameras", instances.probedCameras);
handle("instance-exits:get", instances.exits);
const viewers = createViewers({ dir: DIR, data: DATA, shuttingDown: () => shuttingDown });
const telecanvas = createTeleCanvasService({ dir: DIR, storeMain, connector: services.connector });
const updates = createUpdateCheck({ storeMain });
const windows: ReturnType<typeof createWindows> = createWindows({
  isDev: IS_DEV,
  devUrl: VITE_DEV_SERVER_URL,
  rendererDist: RENDERER_DIST,
  preload,
  storeMain,
  registry: () => registry,
  drainSessions: instances.drainSessions,
  attachViewer: viewers.attachWindow,
  devRestart: () => void shutdown("relaunch"),
  windowBySender,
  webContentsByWindowId,
});
const { manager } = windows;

// ---- Shutdown (quit and dev restart) --------------------------------------
// One order for both: confirm exports, refuse new windows and instances, close
// windows (their teardown flushes before the instance handshakes), then release
// hardware alongside a bounded service stop. The watchdog stands down only when
// every instance is proven disarmed; otherwise main exits with the state file in
// place and the detached watchdog quiesces.
// spec: docs/spec/application/windows.md#quiescence
const shutdown = createShutdown({
  confirmExports: viewers.confirmExports,
  begin: async (next) => {
    shuttingDown = true;
    const manifest = next === "relaunch" ? manager.collectManifest() : null;
    manager.markQuitting();
    registry.close();
    if (manifest)
      await saveManifest(DATA, manifest).catch((error) =>
        console.error("Failed to persist window manifest:", error));
  },
  closeWindows: windows.closeAll,
  releaseHardware: () => registry.releaseAll(),
  stopServices: async () => {
    instances.killProbe();
    telecanvas.killAll();
    await Promise.all([services.stop(), viewers.killAll()]);
  },
  standDownWatchdog: hardware.standDownWatchdog,
  leaveUnreleased: hardware.leaveUnreleased,
  finish: (next) => {
    if (next === "relaunch") {
      app.relaunch({ args: withoutAgentCliOptions(process.argv.slice(1)) });
      app.exit(0);
      return;
    }
    quitReady = true;
    app.quit();
  },
});

// ---- Recordings and file association ---------------------------------------
// `.fcap` is what the recorder writes; `.fovea` still opens read-only. macOS
// `open-file` can fire before ready, so paths queue until windows can spawn.
const RECORDING_EXTENSIONS = ["fcap", "fovea"] as const;
const isRecordingPath = (p: string): boolean =>
  RECORDING_EXTENSIONS.some((ext) => p.toLowerCase().endsWith(`.${ext}`));
const openViewer = (file: string) => void manager.open("viewer", { path: file });

async function openRecordingDialog(): Promise<void> {
  const result = await dialog.showOpenDialog({
    title: "Open Recording",
    filters: [{ name: "FoveaCam Recording", extensions: [...RECORDING_EXTENSIONS] }],
    properties: ["openFile", "multiSelections"],
  });
  if (!result.canceled) result.filePaths.forEach(openViewer);
}

const pendingOpenFiles: string[] = [];
let windowsReady = false;
function openExternal(p: string): void {
  if (!isRecordingPath(p)) return;
  if (windowsReady) openViewer(p);
  else pendingOpenFiles.push(p);
}
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  openExternal(filePath);
});
process.argv.filter(isRecordingPath).forEach(openExternal);

// ---- Startup ---------------------------------------------------------------
async function createInitialWindows(): Promise<void> {
  // A dev restart restores its one-shot manifest; anything else boots Welcome.
  const manifest = IS_DEV ? await consumeManifest(DATA) : null;
  await manager.restore(planFromManifest(manifest));
  windowsReady = true;
  pendingOpenFiles.splice(0).forEach(openViewer);
}

app
  .whenReady()
  .then(hardware.sweepStaleWatchdogState)
  .then(hardware.raisePreviousUnreleased)
  .then(() => installAppMenu({
    isDev: IS_DEV,
    openApp: (id) => void manager.openApp(id),
    openSettings: () => void manager.open("config"),
    openConnector: windows.openConnector,
    openRecording: () => void openRecordingDialog(),
    checkForUpdates: app.isPackaged ? () => void updates.checkNow() : undefined,
  }))
  // Migrations run before any reader, so no client sees a half-migrated store.
  .then(migrateStoreOnBoot)
  // No orchestrator at startup: app instances fork with their window. The probe
  // and the watchdog are up for the whole session.
  .then(instances.spawnProbe)
  .then(hardware.spawnWatchdog)
  .then(telecanvas.start)
  .then(services.start)
  .then(async (options) => {
    await createInitialWindows();
    if (options) await services.enableAgent(options);
    await updates.start();
  })
  .catch(error => console.error("Startup failed:", error));

app.on("before-quit", (event) => {
  if (quitReady) return;
  event.preventDefault();
  void shutdown("quit");
});

app.on("window-all-closed", () => {
  if (shuttingDown || manager.isSwitchingApp()) return;
  // With no app window there is no hardware instance; macOS idles with its menu bar.
  if (process.platform !== "darwin") app.quit();
});

function focusOrWelcome(): void {
  const open = manager.windows();
  if (open.length > 0) open[0].focus();
  else if (!manager.isSwitchingApp()) manager.open("welcome");
}

app.on("second-instance", (_e, commandLine = []) => {
  const files = commandLine.filter(isRecordingPath);
  if (files.length > 0) files.forEach(openViewer);
  else focusOrWelcome();
});
app.on("activate", focusOrWelcome);
