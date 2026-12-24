// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The update check of the packaged app: a daily look at GitHub, a titlebar mark in every
// window, and the menu's check on demand. It never downloads or installs anything.
// spec: docs/spec/application/windows.md#update-check

import { app, dialog, shell } from "electron";
import { APP_CONFIG_PATH } from "@lib/config-schema";
import {
  automaticCheckOn, createUpdateChecker, isReleasePage, scheduleChecks, type AvailableUpdate, type UpdateResult,
} from "@lib/update-check";
import { broadcast, handle } from "./ipc";
import type { StoreMain } from "./store-main";

export function createUpdateCheck({ storeMain }: { storeMain: StoreMain }) {
  const ask = createUpdateChecker(app.getVersion());
  let available: AvailableUpdate | null = null;

  async function check(): Promise<UpdateResult> {
    const result = await ask();
    if (result.kind !== "unreachable") {
      available = result.kind === "newer" ? { version: result.version, url: result.url } : null;
      broadcast("update:available", available);
    }
    return result;
  }

  async function openPage(): Promise<void> {
    if (available && isReleasePage(available.url)) await shell.openExternal(available.url);
  }
  handle("update:get", () => available);
  handle("update:open", openPage);

  /** Follow the setting; call after the store migrations ran. */
  async function start(): Promise<void> {
    if (!app.isPackaged) return;
    const agentLaunch = process.argv.includes("--agent-api");
    let stop: (() => void) | null = null;
    await storeMain.watch<{ update_check?: unknown }>(APP_CONFIG_PATH, {}, (config) => {
      const on = automaticCheckOn(config, agentLaunch);
      if (on) stop ??= scheduleChecks(() => void check());
      else { stop?.(); stop = null; }
    });
  }

  async function checkNow(): Promise<void> {
    const result = await check();
    if (result.kind === "newer") {
      const { response } = await dialog.showMessageBox({
        message: `FoveaCam Duo ${result.version} is available`,
        detail: `Installed: ${app.getVersion()}`,
        buttons: ["Open Release Page", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) await openPage();
    } else if (result.kind === "current") {
      await dialog.showMessageBox({ message: `FoveaCam Duo ${app.getVersion()} is up to date` });
    } else {
      await dialog.showMessageBox({ type: "warning", message: "GitHub could not be reached" });
    }
  }

  return { start, checkNow };
}
