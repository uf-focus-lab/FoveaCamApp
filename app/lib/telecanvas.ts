// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// TeleCanvas shared contract. Pure data — Vue-free AND Node-free — so every consumer can
// load it (renderer, the typed IPC bridge, the main-side host manager). Two modes
// (config tele_canvas_mode): `client` (default — PUT the merged projection SVG to a remote
// TeleCanvas server URL) and `host` (spin up the published `telecanvas` package server in a
// utilityProcess; the push path just targets 127.0.0.1:<port>).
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

/** The full PUSH-TARGET config an app window's `Pusher` needs to know WHERE to
 *  PUT its merged projection SVG — the {mode, url, port} triple. This is
 *  broadcast by MAIN (the single always-alive process) to EVERY window on every
 *  change, so an app window learns a settings edit made in a DIFFERENT
 *  orchestrator instance (disposable-orchestrator: each app + the settings
 *  window run their own instance, so the per-instance `["config"]` store-hub
 *  broadcast does NOT cross instances — main is the cross-instance authority,
 *  exactly as it already is for the host process lifecycle + status). */
export interface TeleCanvasTarget {
  mode: TeleCanvasMode;
  /** The client-mode remote server URL (empty = disabled). */
  url: string;
  /** The host-mode server port. */
  port: number;
}

/** The pre-nudge default push target (client mode, disabled). */
export const IDLE_TELECANVAS_TARGET: TeleCanvasTarget = {
  mode: "client",
  url: "",
  port: DEFAULT_TELECANVAS_PORT,
};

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
