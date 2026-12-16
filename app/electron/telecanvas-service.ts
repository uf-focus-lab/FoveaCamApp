// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// TeleCanvas as MAIN runs it: MAIN watches the config document, runs the host
// utilityProcess in host mode (TeleCanvasManager), and broadcasts the push target and
// host status to every window, whichever orchestrator instance it is on.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas

import { utilityProcess } from "electron";
import os from "node:os";
import path from "node:path";
import { APP_CONFIG_PATH } from "@lib/config-schema";
import { IDLE_TELECANVAS_TARGET, teleCanvasTargetOf, type TeleCanvasTarget } from "@lib/telecanvas";
import { broadcast, handle } from "./ipc";
import type { StoreMain } from "./store-main";
import { TeleCanvasManager, type HostHandle } from "./telecanvas-manager";

const sameTarget = (a: TeleCanvasTarget, b: TeleCanvasTarget) =>
  a.mode === b.mode && a.url === b.url && a.port === b.port;

export function createTeleCanvasService({ dir, storeMain }: { dir: string; storeMain: StoreMain }) {
  let target: TeleCanvasTarget = { ...IDLE_TELECANVAS_TARGET };

  function fork(port: number): HostHandle {
    const proc = utilityProcess.fork(path.join(dir, "telecanvas-host.js"), [], {
      stdio: "inherit",
      env: { ...process.env, FOVEA_TELECANVAS_PORT: String(port) },
    });
    const host: HostHandle = { kill: () => proc.kill() };
    proc.on("message", (data: unknown) => {
      const msg = data as { type?: string; port?: number; error?: string };
      if (msg?.type === "telecanvas:listening") manager.onListening(host, msg.port ?? port);
      else if (msg?.type === "telecanvas:error") manager.onError(host, msg.error ?? "host server failed to listen");
    });
    proc.on("exit", () => manager.onExit(host));
    return host;
  }

  const manager = new TeleCanvasManager({
    fork,
    interfaces: () => os.networkInterfaces(),
    // A host (re)listen re-announces the target, so the Pusher refills a fresh host.
    onStatus: (status) => {
      broadcast("telecanvas:status", status);
      broadcast("telecanvas:target", target);
    },
  });

  handle("telecanvas:get-status", () => manager.status());
  handle("telecanvas:get-target", () => target);

  /** Follow the config document; call after the store migrations ran. */
  function start(): Promise<unknown> {
    return storeMain.watch(APP_CONFIG_PATH, {}, (config) => {
      const next = teleCanvasTargetOf(config);
      if (sameTarget(next, target)) return;
      target = next;
      manager.apply(next.mode, next.port);
    });
  }

  return { start, killAll: () => manager.killAll() };
}
