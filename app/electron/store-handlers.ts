// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The windows' store channels. A write goes through only for a window that may write
// that document; reads are open but for main's own documents.
// spec: docs/spec/application/windows.md#config-store

import { existsSync } from "node:fs";
import { shell, type WebContents } from "electron";
import type { WindowClass } from "@lib/windows";
import { storeFile } from "../orchestrator/store.js";
import { POPUP_DOCUMENT } from "./connector-popup";
import { handle, handleFrom } from "./ipc";
import { writablePath } from "./store-access";
import type { StoreMain } from "./store-main";

/** They have their own channels; no window reads or writes them as a store document. */
const MAIN_DOCUMENTS = new Set(["connector", POPUP_DOCUMENT, "telecanvas-displays"]);

function windowPath(path: string[]): string[] {
  if (MAIN_DOCUMENTS.has(path[0]!)) throw new Error(`No window may open the ${path[0]} document.`);
  return path;
}

export function serveStore(store: StoreMain, classOf: (sender: WebContents) => WindowClass | undefined): void {
  const writable = (sender: WebContents, path: string[]) => windowPath(writablePath(classOf(sender), path));
  handleFrom("store:read", (e, path, fallback) => store.read(e.sender, windowPath(path), fallback));
  handle("store:read-once", (path, fallback) => store.readOnce(windowPath(path), fallback));
  handleFrom("store:patch", (e, path, ops) => store.patch(e.sender, writable(e.sender, path), ops));
  handleFrom("store:clear", (e, path) => store.clear(e.sender, writable(e.sender, path)));
  handle("store:list", (path) => store.list(path));
  // Calibration records are never hard-deleted: the file goes to the OS trash first.
  handleFrom("store:trash", async (e, path) => {
    const file = storeFile(writable(e.sender, path));
    if (existsSync(file)) {
      try {
        await shell.trashItem(file);
      } catch (error) {
        console.error(`[store] trashItem failed for ${file}: ${error}`);
      }
    }
    await store.clear(e.sender, path);
  });
}
