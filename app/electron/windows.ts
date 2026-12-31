// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// BrowserWindows as MAIN builds them from the `WINDOWS` table, the window manager that
// owns them, and the renderer requests that open, reset or restart windows.
// spec: docs/spec/application/windows.md#window-manager

import { BrowserWindow, dialog, type WebContents } from "electron";
import path from "node:path";
import { createSaveRun } from "@lib/save-run";
import { resolveDefaultSavePath } from "@lib/util/fs";
import { appById, APPS, isDecoderInspectorWindow, PROFILER_INSTANCE_PARAM, PROFILER_SESSION_PARAM, TITLE_BAR_HEIGHT, WINDOWS, type PreloadKind, type WindowParams } from "@lib/windows";
import { createConnectorPopup } from "./connector-popup";
import { attachDecoderInspector, registerDecoderInspectorIpc } from "./decoder-inspector";
import { showing, type Foreground } from "./foreground";
import { handleFrom, on, onFrom, pushTo, registerCaller } from "./ipc";
import { KILL_GRACE_MS, QUIESCE_MS, type OrchestratorInstances } from "./orchestrator-instances";
import type { KnownWindow } from "./instances";
import type { StoreMain } from "./store-main";
import { endsVisit } from "./lost-page";
import { createOpenApp } from "./open-app";
import { getIcon } from "./util";
import { confine, isEntryURL, isolationOf } from "./window-isolation";
import { WindowManager, type ManagedWindow, type WindowDescriptor } from "./window-manager";

export interface WindowDeps {
  isDev: boolean;
  devUrl: string | undefined;
  rendererDist: string;
  preload: Record<PreloadKind, string>;
  storeMain: StoreMain;
  registry(): OrchestratorInstances;
  endCurrent(): Promise<{ ok: boolean; reason?: string }>;
  attachViewer(win: BrowserWindow, file: string): void;
  devRestart(): void;
  openRecording(): void;
  foreground: Pick<Foreground, "active">;
  windowBySender: Map<number, KnownWindow>;
  webContentsByWindowId: Map<string, WebContents>;
}

const delay = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!pred() && Date.now() - start < timeoutMs) await delay(50);
}

export function createWindows(deps: WindowDeps) {
  const { isDev, devUrl, storeMain, windowBySender, webContentsByWindowId } = deps;
  const registry = () => deps.registry();
  const pendingLocalPreferenceResets = new WeakSet<WebContents>();
  // Bound once at spawn: a capture preview shares its app's run.
  const saveRuns = new Map<string, ReturnType<typeof createSaveRun>>();

  function entryURL(desc: WindowDescriptor): { url?: string; file?: string; search?: string } {
    // A restored URL is honoured only on the dev origin.
    if (desc.url && isDev && desc.url.startsWith(devUrl!)) return { url: desc.url };
    if (isDev) return { url: new URL(desc.entry + (desc.search ?? ""), devUrl).href };
    return { file: path.join(deps.rendererDist, desc.entry), search: desc.search };
  }

  function windowOptions(desc: WindowDescriptor): Electron.BrowserWindowConstructorOptions {
    const spec = WINDOWS[desc.class];
    const app = desc.appId ? appById(desc.appId) : undefined;
    const { width, height, minWidth, minHeight } = { ...spec.bounds, ...spec.smallest?.[new URLSearchParams(desc.search).get("kind") ?? ""], ...app?.smallest, ...app?.opens };
    return {
      ...(spec.popup ? { frame: false, fullscreenable: false, maximizable: false, minimizable: false } : {
        titleBarStyle: "hidden" as const,
        titleBarOverlay: { color: "#2f3241", symbolColor: "#74b1be", height: TITLE_BAR_HEIGHT },
      }),
      backgroundColor: "black",
      icon: getIcon("icon.ico"),
      title: desc.class === "app" ? `FoveaCam Duo — ${appById(desc.appId!)?.title ?? desc.appId}` : spec.title,
      width,
      height,
      ...(minWidth !== undefined ? { minWidth } : {}),
      ...(minHeight !== undefined ? { minHeight } : {}),
      webPreferences: {
        ...isolationOf(desc.class, deps.preload),
        // This window samples stereo pairs for vergence even when the gallery covers it.
        backgroundThrottling: desc.appId !== "multi-fovea",
      },
    };
  }

  function spawnWindow(desc: WindowDescriptor): ManagedWindow {
    const query = new URLSearchParams(desc.search);
    const inspector = desc.class === "debug" && isDecoderInspectorWindow(query.get("session"), query.get("kind"));
    const quiet = showing(deps.foreground.active(), desc) === "quiet";
    const win = new BrowserWindow({
      ...windowOptions(desc),
      show: !quiet,
      ...(desc.bounds ?? {}),
      ...(inspector ? { maximizable: false, fullscreenable: false } : {}),
      ...(desc.fullscreen ? { fullscreen: true } : {}),
    });
    if (inspector) attachDecoderInspector(win);
    if (desc.class === "connector") popup.attach(win);
    if (quiet) win.showInactive();
    if (desc.maximized && !desc.fullscreen) win.maximize();
    else if (desc.class === "app" && !desc.bounds && !desc.fullscreen) win.maximize();

    const target = entryURL(desc);
    const isOwn = (url: string) => isEntryURL(url, deps.rendererDist, [desc.entry], isDev ? devUrl : undefined);
    registerCaller(win.webContents, desc.class, isOwn);
    confine(win.webContents, isOwn);
    if (desc.resetLocalPreferences) pendingLocalPreferenceResets.add(win.webContents);
    if (target.url) void win.loadURL(target.url);
    else void win.loadFile(target.file!, target.search ? { search: target.search } : undefined);

    win.on("enter-full-screen", () => pushTo(win.webContents, "window:fullscreen", true));
    win.on("leave-full-screen", () => pushTo(win.webContents, "window:fullscreen", false));

    // Ctrl/Cmd-R is the recorder trigger, never a reload; Ctrl/Cmd-Shift-R is the
    // dev full restart and does nothing in production.
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const mod = process.platform === "darwin" ? input.meta : input.control;
      if (!mod || input.key.toLowerCase() !== "r") return;
      event.preventDefault();
      if (!input.shift) pushTo(win.webContents, "recorder:trigger");
      else if (isDev) deps.devRestart();
    });

    // The welcome rule respawns after "closed", when the window can no longer answer.
    const displayState = () => ({ bounds: win.getBounds(), fullscreen: win.isFullScreen(), maximized: win.isMaximized() });
    let lastDisplayState = displayState();
    let closing = false;
    win.on("close", () => {
      closing = true;
      lastDisplayState = displayState();
    });

    const lost = (why: string) => {
      if (closing || win.isDestroyed()) return;
      console.error(`[main] ${desc.windowId} lost its page (${why}): closing it`);
      win.close();
    };
    win.webContents.on("render-process-gone", (_event, { reason }) => {
      if (endsVisit(desc.class, "render-process-gone")) lost(reason);
    });
    win.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      if (endsVisit(desc.class, "did-fail-load", isMainFrame, code)) lost(description || String(code));
    });

    const managed: ManagedWindow = {
      class: desc.class,
      appId: desc.appId,
      owner: desc.owner,
      key: desc.key,
      windowId: desc.windowId,
      focus: () => {
        if (win.isMinimized()) win.restore();
        win.focus();
      },
      close: () => win.close(),
      isDestroyed: () => win.isDestroyed(),
      isClosing: () => closing,
      getURL: () => win.webContents.getURL(),
      getBounds: () => (win.isDestroyed() ? lastDisplayState.bounds : win.getBounds()),
      isFullScreen: () => (win.isDestroyed() ? lastDisplayState.fullscreen : win.isFullScreen()),
      isMaximized: () => (win.isDestroyed() ? lastDisplayState.maximized : win.isMaximized()),
    };
    // An app window forks a fresh hardware instance and owns it: its close disposes it.
    if (desc.class === "app" && desc.appId && desc.windowId) {
      const inst = registry().open(desc.appId);
      registry().claimWindow(inst.id, desc.windowId);
    }
    if (desc.windowId) {
      const windowId = desc.windowId;
      const senderId = win.webContents.id;
      windowBySender.set(senderId, { windowId, caller: { class: desc.class, app: desc.appId ?? desc.owner?.appId } });
      webContentsByWindowId.set(windowId, win.webContents);
      if (desc.class === "app" && desc.appId) {
        saveRuns.set(windowId, createSaveRun(desc.appId, resolveDefaultSavePath));
      } else if (desc.class === "debug" && query.get("kind") === "capture" && desc.owner?.windowId) {
        const run = saveRuns.get(desc.owner.windowId);
        if (run) saveRuns.set(windowId, run);
      }
      const stopSaveUpdates = saveRuns.get(windowId)?.onSaveRunChanged(
        state => pushTo(win.webContents, "save-run:changed", state),
      );
      win.on("closed", () => {
        stopSaveUpdates?.();
        saveRuns.delete(windowId);
        windowBySender.delete(senderId);
        webContentsByWindowId.delete(windowId);
        if (desc.class === "connector") return;
        // The `win/<id>` teardown goes to the bound instance, else the current one;
        // a dead binding has nothing to notify. The registry disposes an instance
        // when its last owned window is gone.
        const owner = registry().boundInstance(windowId) ?? registry().currentHardware();
        if (owner && owner.phase !== "dead") owner.proc.postMessage({ type: "window:closed", windowId });
        registry().onWindowClosed(windowId);
      });
    }
    if (desc.class === "viewer") deps.attachViewer(win, query.get("path") ?? "");
    win.on("closed", () => manager.onWindowClosed(managed));
    return managed;
  }

  const manager = new WindowManager({
    spawn: spawnWindow,
    isActive: deps.foreground.active,
    endCurrent: deps.endCurrent,
    notifyRefusal: (reason, busy = true) => {
      void dialog.showMessageBox({
        type: "warning",
        title: "Cannot switch apps",
        message: busy ? "The current app is busy." : "The app did not open.",
        detail: busy ? `${reason}. Finish or stop it, then try again.` : reason,
      });
    },
  });

  const openApp = createOpenApp({ apps: APPS.filter((app) => !app.dev || isDev), manager, registry });

  const popup = createConnectorPopup({ storeMain, show: (bounds) => void manager.open("connector", {}, { bounds }) });
  const openConnector = () => void popup.open(BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null);

  function saveRunFor(sender: WebContents) {
    const windowId = windowBySender.get(sender.id)?.windowId;
    const run = windowId && saveRuns.get(windowId);
    if (!run) throw new Error("No active save run for this window");
    return run;
  }
  handleFrom("save-run:read", (e, base) => saveRunFor(e.sender).readSaveRun(base));
  handleFrom("save-run:commit", (e, change) => saveRunFor(e.sender).commitSaveRun(change));

  registerDecoderInspectorIpc();
  onFrom("window:set-pinned", (event, pinned) => {
    BrowserWindow.fromWebContents(event.sender)?.setAlwaysOnTop(!!pinned);
  });
  on("window:open-config", () => manager.open("config"));
  on("window:open-recording", deps.openRecording);
  on("window:open-telecanvas", () => manager.open("telecanvas"));
  onFrom("window:open-connector", (event, at) => void popup.open(BrowserWindow.fromWebContents(event.sender), at));
  on("window:open-app", (appId) => {
    if (typeof appId === "string") void openApp(appId, "operator");
  });
  // Pinned to the current app instance as an observer: closing it never disposes
  // the instance, and the instance's death never closes it.
  on("open-profiler-window", () => {
    const inst = registry().currentHardware();
    const params: WindowParams = inst ? { [PROFILER_INSTANCE_PARAM]: inst.id, [PROFILER_SESSION_PARAM]: inst.sessionName } : {};
    const win = manager.open("profiler", params);
    if (inst && win?.windowId) registry().attachWindow(inst.id, win.windowId);
  });
  on("window:open-projection", (pane) => {
    if (typeof pane === "string" && pane) manager.open("projection", { pane });
  });
  // The app owns its debug windows; they close with it.
  const debugWindow = (session: string, kind?: string) =>
    [{ session, kind: kind || "debugger" }, { owner: manager.appWindow() ?? undefined }] as const;
  on("window:toggle-debug", (session, kind) => {
    if (typeof session === "string") manager.toggle("debug", ...debugWindow(session, kind));
  });
  on("window:open-debug", (session, kind) => {
    if (typeof session === "string") manager.open("debug", ...debugWindow(session, kind));
  });

  handleFrom("window:reset-sub-app", async ({ sender: wc }) => {
    const owner = manager.appWindow();
    const meta = owner?.appId ? appById(owner.appId) : undefined;
    const windowId = owner?.windowId;
    if (!owner || !meta?.preferences || !windowId || webContentsByWindowId.get(windowId) !== wc)
      throw new Error("Reset requires the active sub-app window.");
    const browser = BrowserWindow.fromWebContents(wc);
    if (!browser) throw new Error("The sub-app window has closed.");
    const { response } = await dialog.showMessageBox(browser, {
      type: "warning",
      title: "Reset Sub-app",
      message: `Reset ${meta.title} to defaults?`,
      detail: "This clears its saved preferences and restarts the sub-app.",
      buttons: ["Cancel", "Reset Sub-app"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;

    const instance = registry().instanceForWindow(windowId);
    try {
      await manager.replaceApp(owner, async (writers) => {
        // Wait for the closing renderers and the process exit (its store detach);
        // the authority then drains any ops it already began.
        const writersClosed = () =>
          writers.every((writer) => writer.isDestroyed()) &&
          (!instance || registry().get(instance.id)?.phase === "dead");
        await waitUntil(writersClosed, QUIESCE_MS + KILL_GRACE_MS + 1000);
        if (!writersClosed()) throw new Error("The previous sub-app did not close in time.");
        await storeMain.clearPreferences(meta.preferences?.storeNamespaces ?? []);
      });
    } catch (error) {
      if (!wc.isDestroyed()) throw error;
      void dialog.showMessageBox({
        type: "error",
        message: `Could not reset ${meta.title}.`,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  });
  // CrashReport's reopen: a window bound to a dead instance is replaced in place;
  // the new instance waits for the janitor through the hardware-clear gate.
  handleFrom("window:restart-app", async ({ sender: wc }) => {
    const senderId = windowBySender.get(wc.id)?.windowId;
    const sender = manager.windows().find((w) => w.windowId === senderId);
    const owner = sender?.class === "app" ? sender : sender?.owner;
    if (!owner?.windowId || owner !== manager.appWindow())
      throw new Error("Restart requires the active sub-app window.");
    if (registry().boundInstance(owner.windowId)?.phase !== "dead")
      throw new Error("The sub-app is still running.");
    await manager.replaceApp(owner);
  });
  handleFrom("window:consume-local-preference-reset", ({ sender }) => pendingLocalPreferenceResets.delete(sender));

  /** Every window gone, or the bound elapsed. */
  const closeAll = async () => {
    manager.closeAll();
    await waitUntil(() => BrowserWindow.getAllWindows().every((w) => w.isDestroyed()), 3000);
  };

  return { manager, openApp, closeAll, openConnector };
}
