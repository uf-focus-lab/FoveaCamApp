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
import { bridgeInvokes, bridgeListens, bridgeSends, type FoveaBridge } from "./bridge";

const table = <M extends string, C extends string>(methods: Record<M, C>, wrap: (channel: C) => unknown) =>
  Object.fromEntries(Object.entries<C>(methods).map(([method, channel]) => [method, wrap(channel)]));

export function installBridge() {
  ipcRenderer.on("orchestrator:port", (e) => {
    window.postMessage("orchestrator:port", "*", e.ports);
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
