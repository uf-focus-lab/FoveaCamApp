// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Main-side ends of the typed bridge channel table (bridge.ts): a wrong channel name or
// argument shape is a compile error on both sides.

import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { InvokeChannels, PushChannels, SendChannels } from "./bridge";

type InvokeResult<K extends keyof InvokeChannels> = InvokeChannels[K]["ret"] | Promise<InvokeChannels[K]["ret"]>;

export function handle<K extends keyof InvokeChannels>(
  channel: K,
  fn: (...args: InvokeChannels[K]["args"]) => InvokeResult<K>,
): void {
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as InvokeChannels[K]["args"])));
}

export function handleFrom<K extends keyof InvokeChannels>(
  channel: K,
  fn: (event: IpcMainInvokeEvent, ...args: InvokeChannels[K]["args"]) => InvokeResult<K>,
): void {
  ipcMain.handle(channel, (e, ...args) => fn(e, ...(args as InvokeChannels[K]["args"])));
}

export function on<K extends keyof SendChannels>(channel: K, fn: (...args: SendChannels[K]) => void): void {
  ipcMain.on(channel, (_e, ...args) => fn(...(args as SendChannels[K])));
}

export function onFrom<K extends keyof SendChannels>(
  channel: K,
  fn: (event: IpcMainEvent, ...args: SendChannels[K]) => void,
): void {
  ipcMain.on(channel, (e, ...args) => fn(e, ...(args as SendChannels[K])));
}

/** A push to a dying window is dropped, never fatal: the render frame can be
 *  disposed between `isDestroyed()` and `send`. */
export function pushTo<K extends keyof PushChannels>(wc: WebContents, channel: K, ...args: PushChannels[K]): void {
  if (wc.isDestroyed()) return;
  try {
    wc.send(channel, ...args);
  } catch (e) {
    console.debug(`[push] drop "${channel}" → ${(e as Error).message}`);
  }
}

export function broadcast<K extends keyof PushChannels>(channel: K, ...args: PushChannels[K]): void {
  for (const w of BrowserWindow.getAllWindows()) pushTo(w.webContents, channel, ...args);
}
