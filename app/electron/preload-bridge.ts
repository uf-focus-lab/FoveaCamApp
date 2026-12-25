// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Shared `foveaBridge` installer for every preload entry, derived from the bridge
// tables. The orchestrator MessagePort cannot cross `contextBridge`, so it reaches the
// main world via `window.postMessage`. Each preload entry is its own build pass, so
// this module and bridge.ts inline; sandboxed preloads cannot require sibling chunks.
import { contextBridge, ipcRenderer } from "electron";
import type { WindowClass } from "@lib/windows";
import { bridgeInvokes, bridgeListens, bridgeSends, type FoveaBridge } from "./bridge";
import { WINDOW_CLASS_ARG, WINDOW_METHODS } from "./bridge-access";

const kind = process.argv.find((arg) => arg.startsWith(WINDOW_CLASS_ARG))?.slice(WINDOW_CLASS_ARG.length) as WindowClass | undefined;
const own = new Set<string>(kind && WINDOW_METHODS[kind]);

const table = <M extends string, C extends string>(methods: Record<M, C>, wrap: (channel: C) => unknown) =>
  Object.fromEntries(Object.entries<C>(methods).filter(([method]) => own.has(method)).map(([method, channel]) => [method, wrap(channel)]));

/** `grants` gets the names of the rings that the orchestrator lets this window read. */
export function installBridge({ grants }: { grants?: (ring: string) => void } = {}) {
  ipcRenderer.on("orchestrator:port", (e) => {
    const [page, rings] = e.ports;
    if (rings && grants) rings.onmessage = ({ data }) => grants(data);
    window.postMessage("orchestrator:port", "*", [page!]);
  });

  const bridge = {
    ...table(bridgeInvokes, (channel) => (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)),
    ...table(bridgeSends, (channel) => (...args: unknown[]) => ipcRenderer.send(channel, ...args)),
    ...table(bridgeListens, (channel) => (cb: (...args: unknown[]) => void) => {
      const wrapped = (_e: unknown, ...args: unknown[]) => cb(...args);
      ipcRenderer.on(channel, wrapped);
      return () => void ipcRenderer.removeListener(channel, wrapped);
    }),
  } as FoveaBridge;

  contextBridge.exposeInMainWorld("foveaBridge", bridge);
}
