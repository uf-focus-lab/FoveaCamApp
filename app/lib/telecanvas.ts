// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// TeleCanvas shared contract, Vue-free and Node-free. Two modes (config
// tele_canvas_mode): `client` (default) PUTs the merged projection SVG to a remote
// TeleCanvas server URL; `host` runs the `telecanvas` package server in a utilityProcess
// and the push targets 127.0.0.1:<port>.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas

export type TeleCanvasMode = "client" | "host";

/** Unprivileged default host port — matches the published `telecanvas`
 *  package's own DEFAULT_PORT. */
export const DEFAULT_TELECANVAS_PORT = 8100;

/** Host-server status the main-side manager pushes to every renderer (and
 *  answers `telecanvas:get-status` with). In client mode the host is off:
 *  `listening=false`, `port=null`, `urls=[]`. */
export interface TeleCanvasStatus {
  mode: TeleCanvasMode;
  /** The host http server is bound + accepting connections (host mode only). */
  listening: boolean;
  /** The port the host is (attempting to) listen on, or null in client mode. */
  port: number | null;
  /** Reachable viewer URLs while host+listening: `http://localhost:<port>/`
   *  plus one per external IPv4 the machine advertises. Empty otherwise. */
  urls: string[];
  /** Last host error (e.g. EADDRINUSE), or null. */
  error: string | null;
}

/** A fresh "client mode, nothing running" status — the pre-spawn default and
 *  what a client-mode manager reports. */
export const IDLE_TELECANVAS_STATUS: TeleCanvasStatus = {
  mode: "client",
  listening: false,
  port: null,
  urls: [],
  error: null,
};

/** Where an app window's `Pusher` PUTs the merged projection SVG. MAIN derives it
 *  from the config document and broadcasts it to every window. */
export interface TeleCanvasTarget {
  mode: TeleCanvasMode;
  /** The client-mode remote server URL (empty = disabled). */
  url: string;
  /** The host-mode server port. */
  port: number;
}

/** The default push target (client mode, disabled). */
export const IDLE_TELECANVAS_TARGET: TeleCanvasTarget = {
  mode: "client",
  url: "",
  port: DEFAULT_TELECANVAS_PORT,
};

/** The push target a config document selects. */
export function teleCanvasTargetOf(config: {
  tele_canvas_mode?: TeleCanvasMode;
  tele_canvas_url?: string;
  tele_canvas_port?: number;
} | undefined): TeleCanvasTarget {
  return {
    mode: config?.tele_canvas_mode === "host" ? "host" : "client",
    url: typeof config?.tele_canvas_url === "string" ? config.tele_canvas_url : "",
    port: Number(config?.tele_canvas_port) || DEFAULT_TELECANVAS_PORT,
  };
}

/** Resolve the active PUT target URL for a push-target config, or `""` when
 *  disabled (client mode with no URL). Pure + shared so the app-window `Pusher`
 *  and any test agree on the exact URL each mode targets:
 *    • host   → this machine's own server at `http://127.0.0.1:<port>/`.
 *    • client → the configured remote `url` (empty = disabled / "off"). */
export function teleCanvasTarget(t: TeleCanvasTarget): string {
  if ((t.mode ?? "client") === "host")
    return `http://127.0.0.1:${t.port || DEFAULT_TELECANVAS_PORT}/`;
  return t.url ?? "";
}
