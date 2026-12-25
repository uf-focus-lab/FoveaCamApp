// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Viewer windows as MAIN serves them: one playback-engine utilityProcess per window
// (renderers cannot fork Node workers), the export save dialog, and the close
// intercept that asks before running exports are aborted.
// spec: docs/spec/application/viewer.md#topology

import { BrowserWindow, dialog, MessageChannelMain, shell, utilityProcess, webContents } from "electron";
import path from "node:path";
import { handle, handleFrom, onFrom, pushTo } from "./ipc";
import { ViewerEngineManager, type EngineHandle } from "./viewer-engine";

export function createViewers({ dir, data, shuttingDown }: { dir: string; data: string; shuttingDown(): boolean }) {
  const engineEntry = path.join(dir, "viewer-worker.js");

  function createViewerEngine(senderId: number, file: string): EngineHandle {
    const wc = webContents.fromId(senderId) ?? null;
    const proc = utilityProcess.fork(engineEntry, [], {
      stdio: "inherit",
      env: { ...process.env, FOVEA_DATA_PATH: data },
    });
    // utilityProcess queues messages until the child is up.
    const { port1, port2 } = new MessageChannelMain();
    proc.postMessage({ type: "init", file }, [port1]);
    if (wc && !wc.isDestroyed()) wc.postMessage("viewer:port", null, [port2]);

    let killed = false;
    const flushWaiters: Array<() => void> = [];
    proc.on("message", (data: unknown) => {
      if ((data as { type?: string })?.type === "flushed")
        for (const w of flushWaiters.splice(0)) w();
    });
    proc.on("exit", (code) => {
      if (killed) return;
      engines.forget(senderId);
      if (wc && !wc.isDestroyed())
        pushTo(wc, "viewer:engine-down", `Viewer engine exited unexpectedly (code ${code}).`);
    });

    return {
      requestFlush: () =>
        new Promise<void>((resolve) => {
          if (killed) return resolve();
          flushWaiters.push(resolve);
          proc.postMessage({ type: "close" });
        }),
      kill: () => {
        killed = true;
        proc.kill();
      },
    };
  }

  const engines = new ViewerEngineManager({ graceMs: 500, create: createViewerEngine });

  // One engine per window (and so per file); a re-spawn on reload replaces it.
  const files = new Map<number, string>();
  onFrom("viewer:spawn", ({ sender }) => {
    const file = files.get(sender.id);
    if (file) void engines.spawn(sender.id, file);
  });

  // Per viewer webContents: does it have queued or running exports?
  const exportsActive = new Map<number, boolean>();
  const closeConfirmed = new Set<number>();

  onFrom("viewer:exports-active", (event, active) => {
    exportsActive.set(event.sender.id, !!active);
  });
  onFrom("viewer:close-confirmed", (event) => {
    const id = event.sender.id;
    closeConfirmed.add(id);
    exportsActive.set(id, false);
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  handle("export:save-dialog", async (defaultName, ext) => {
    const focused = BrowserWindow.getFocusedWindow();
    const options = {
      defaultPath: `${defaultName}.${ext}`,
      filters: [{ name: ext === "png" ? "PNG image" : `${ext.toUpperCase()} video`, extensions: [ext] }],
    };
    const result = focused ? await dialog.showSaveDialog(focused, options) : await dialog.showSaveDialog(options);
    return result.canceled || !result.filePath ? null : result.filePath;
  });

  handleFrom("viewer:reveal", ({ sender }) => {
    const file = files.get(sender.id);
    if (file) shell.showItemInFolder(file);
  });

  /** Before any teardown: running exports are only abandoned with consent. */
  async function confirmExports(): Promise<boolean> {
    if (![...exportsActive.values()].some(Boolean)) return true;
    const { response } = await dialog.showMessageBox({
      type: "warning",
      title: "Exports running",
      message: "Video exports are still running.",
      detail: "Quitting aborts them.",
      buttons: ["Cancel", "Abort Exports"],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1;
  }

  /** The first close of a window with exports asks the renderer to confirm the
   *  abort; a confirmed or shutdown close passes. Closing flushes the engine. */
  function attachWindow(win: BrowserWindow, file: string): void {
    const key = win.webContents.id;
    files.set(key, file);
    win.on("close", (e) => {
      if (shuttingDown() || closeConfirmed.has(key)) return;
      if (!exportsActive.get(key)) return;
      e.preventDefault();
      pushTo(win.webContents, "viewer:confirm-close");
    });
    win.on("closed", () => {
      files.delete(key);
      exportsActive.delete(key);
      closeConfirmed.delete(key);
      void engines.close(key);
    });
  }

  return { confirmExports, attachWindow, killAll: () => engines.killAll() };
}
