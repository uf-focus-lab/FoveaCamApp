// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// TeleCanvas as MAIN runs it: the config document selects the display, the host process
// runs in host mode, and one writer sends every window's canvas and the calibration target.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas

import { utilityProcess } from "electron";
import os from "node:os";
import path from "node:path";
import { APP_CONFIG_PATH } from "@lib/config-schema";
import { teleCanvasDialUrl, teleCanvasPutUrl, teleCanvasTargetOf } from "@lib/telecanvas";
import type { KnownDisplay } from "@lib/telecanvas-peer";
import type { ConnectorHub } from "./connector-hub";
import { broadcast, handle, onFrom } from "./ipc";
import type { StoreMain } from "./store-main";
import { TeleCanvasDisplay } from "./telecanvas-display";
import { TeleCanvasManager, type HostHandle } from "./telecanvas-manager";

/** One `KnownDisplay` per `displayKey`. */
const DISPLAYS_PATH = ["telecanvas-displays"];
const HTTP_MS = 5_000;

async function request(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

export function createTeleCanvasService({ dir, storeMain, connector }: { dir: string; storeMain: StoreMain; connector: ConnectorHub }) {
  let displays: Record<string, KnownDisplay> = {};
  const display = new TeleCanvasDisplay({
    known: key => displays[key],
    remember(key, value) {
      displays = { ...displays, [key]: value };
      void storeMain.setKey(DISPLAYS_PATH, key, value).catch(error => console.error("[telecanvas] display not saved:", error));
    },
    dispatcher: connector.dispatcher,
    put: async (url, svg) => { await request(url, { method: "PUT", body: svg }); },
    getJson: async url => (await request(url, {})).json(),
    onChange: () => broadcast("telecanvas:canvas-changed"),
  });
  connector.onList(changed => display.onList(changed));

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
    onStatus: (status) => {
      broadcast("telecanvas:status", status);
      if (status.listening) display.refill();
    },
  });

  handle("telecanvas:get-status", () => manager.status());
  handle("telecanvas:get-canvas", () => display.status());
  handle("telecanvas:set-panel", (panel) => display.setPanel(panel));
  const watched = new Set<number>();
  onFrom("telecanvas:push", ({ sender }, svg) => {
    const { id } = sender;
    if (!watched.has(id)) {
      watched.add(id);
      sender.once("destroyed", () => { watched.delete(id); display.forget(id); });
    }
    display.push(id, svg);
  });

  /** Follow the config document; call after the store migrations ran. */
  async function start(): Promise<void> {
    await storeMain.watch<Record<string, KnownDisplay>>(DISPLAYS_PATH, {}, (known) => { displays = known ?? {}; });
    let applied = "";
    await storeMain.watch(APP_CONFIG_PATH, {}, (config) => {
      const target = teleCanvasTargetOf(config), key = JSON.stringify(target);
      if (key === applied) return;
      applied = key;
      manager.apply(target.mode, target.port);
      display.setPutUrl(teleCanvasPutUrl(target));
      connector.dialTeleCanvas(teleCanvasDialUrl(target));
    });
  }

  return { start, killAll: () => { display.dispose(); manager.killAll(); } };
}
