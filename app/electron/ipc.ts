// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Main-side ends of the typed bridge channel table (bridge.ts): a wrong channel name or
// argument shape is a compile error on both sides.

import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { WindowClass } from "@lib/windows";
import type { InvokeChannels, PushChannels, SendChannels } from "./bridge";
import { mayCall, mayHear } from "./bridge-access";

/** The class main gave each window at its creation; what a page says of itself is not asked. */
const callers = new WeakMap<WebContents, { kind: WindowClass; isOwn(url: string): boolean }>();
/** `isOwn` tells the window's own entry from any other page. */
export const registerCaller = (contents: WebContents, kind: WindowClass, isOwn: (url: string) => boolean): void =>
  void callers.set(contents, { kind, isOwn });

/** Why this message is refused, or null. Only a window's own page may call, not a frame in it. */
function refusal(event: IpcMainEvent | IpcMainInvokeEvent, channel: string): string | null {
  const caller = callers.get(event.sender);
  if (event.senderFrame !== event.sender.mainFrame || !caller?.isOwn(event.sender.getURL()))
    return `Only a window's own page may call ${channel}.`;
  return mayCall(caller.kind, channel) ? null : `The ${caller.kind} window may not call ${channel}.`;
}

type InvokeResult<K extends keyof InvokeChannels> = InvokeChannels[K]["ret"] | Promise<InvokeChannels[K]["ret"]>;

export function handle<K extends keyof InvokeChannels>(
  channel: K,
  fn: (...args: InvokeChannels[K]["args"]) => InvokeResult<K>,
): void {
  handleFrom(channel, (_e, ...args) => fn(...args));
}

export function handleFrom<K extends keyof InvokeChannels>(
  channel: K,
  fn: (event: IpcMainInvokeEvent, ...args: InvokeChannels[K]["args"]) => InvokeResult<K>,
): void {
  ipcMain.handle(channel, (e, ...args) => {
    const refused = refusal(e, channel);
    if (refused) throw new Error(refused);
    return fn(e, ...(args as InvokeChannels[K]["args"]));
  });
}

export function on<K extends keyof SendChannels>(channel: K, fn: (...args: SendChannels[K]) => void): void {
  onFrom(channel, (_e, ...args) => fn(...args));
}

export function onFrom<K extends keyof SendChannels>(
  channel: K,
  fn: (event: IpcMainEvent, ...args: SendChannels[K]) => void,
): void {
  ipcMain.on(channel, (e, ...args) => {
    const refused = refusal(e, channel);
    if (refused) return console.error(`[bridge] ${refused}`);
    fn(e, ...(args as SendChannels[K]));
  });
}

/** Reaches only windows that listen to the channel. A push to a dying window is dropped, never fatal: the render frame can be
 *  disposed between `isDestroyed()` and `send`. */
export function pushTo<K extends keyof PushChannels>(wc: WebContents, channel: K, ...args: PushChannels[K]): void {
  if (wc.isDestroyed() || !mayHear(callers.get(wc)?.kind, channel)) return;
  try {
    wc.send(channel, ...args);
  } catch (e) {
    console.debug(`[push] drop "${channel}" → ${(e as Error).message}`);
  }
}

export function broadcast<K extends keyof PushChannels>(channel: K, ...args: PushChannels[K]): void {
  for (const w of BrowserWindow.getAllWindows()) pushTo(w.webContents, channel, ...args);
}
