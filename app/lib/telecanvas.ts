// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Which TeleCanvas the app draws on, and what main reports of it. Vue-free, Node-free.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas

import { dialUrl } from "./connector/dial-url";
import type { ConnectorFault } from "./connector/types";
import type { ShownTarget, TargetVoid } from "./target-display";
import type { CanvasDescription, Size } from "./telecanvas-peer";

/** `client`: a TeleCanvas server elsewhere, which the app dials. `page`: a page that connects
 *  to the app's connector. `host`: the server the app runs itself. */
export type TeleCanvasMode = "client" | "page" | "host";

/** The published package's own default. */
export const DEFAULT_TELECANVAS_PORT = 8100;

export interface TeleCanvasTarget {
  mode: TeleCanvasMode;
  /** Of the server elsewhere; empty = off. */
  url: string;
  /** Of the app's own server. */
  port: number;
}

export const IDLE_TELECANVAS_TARGET: TeleCanvasTarget = { mode: "client", url: "", port: DEFAULT_TELECANVAS_PORT };

/** The target a config document selects. */
export function teleCanvasTargetOf(config: {
  tele_canvas_mode?: TeleCanvasMode;
  tele_canvas_url?: string;
  tele_canvas_port?: number;
} | undefined): TeleCanvasTarget {
  const { tele_canvas_mode: mode, tele_canvas_url: url, tele_canvas_port: port } = config ?? {};
  return {
    mode: mode === "host" || mode === "page" ? mode : "client",
    url: typeof url === "string" ? url.trim() : "",
    port: Number(port) || DEFAULT_TELECANVAS_PORT,
  };
}

/** Where the canvas is PUT while no peer is connected; empty = nowhere. */
export function teleCanvasPutUrl({ mode, url, port }: TeleCanvasTarget): string {
  if (mode === "host") return `http://127.0.0.1:${port || DEFAULT_TELECANVAS_PORT}/`;
  return mode === "client" ? url : "";
}

/** The peer to dial, or null. The app's own server runs `telecanvas` 0.1.0, which has no connector. */
export function teleCanvasDialUrl({ mode, url }: TeleCanvasTarget): string | null {
  if (mode !== "client" || !url) return null;
  try { return dialUrl(url); } catch { return null; }
}

/** The app's own server. */
export interface TeleCanvasStatus {
  mode: TeleCanvasMode;
  listening: boolean;
  /** Null unless `mode` is `host`. */
  port: number | null;
  /** Viewer addresses while listening: localhost, then one per external IPv4. */
  urls: string[];
  error: string | null;
}

export const IDLE_TELECANVAS_STATUS: TeleCanvasStatus = { mode: "client", listening: false, port: null, urls: [], error: null };

/** How the last canvas or target went out. */
export interface CanvasDelivery {
  /** `show`: a display confirmed it. `put`: a server stored it, and nothing tells whether a display shows it. */
  route: "show" | "put";
  /** Null for `put`, and after another client's drawing replaced it. */
  revision: number | null;
  ms: number | null;
  fault: ConnectorFault | null;
}

/** The display, as main sees it. */
export interface CanvasStatus {
  /** A TeleCanvas peer is connected. */
  connected: boolean;
  /** Its last answer to `describe`; without a peer, what the server says to a GET. */
  display: CanvasDescription | null;
  displayFault: ConnectorFault | null;
  /** Native resolution of the primary viewer's panel, as the operator set it. */
  panel: Size | null;
  delivery: CanvasDelivery | null;
  /** The calibration target, while it holds the display. */
  target: ShownTarget | null;
  /** Why a capture of `target` is void. */
  targetFault: TargetVoid | null;
  /** Why the last `target.show` failed; forgotten when the display changes. */
  targetRefusal: ConnectorFault | null;
}

export const NO_CANVAS: CanvasStatus = { connected: false, display: null, displayFault: null, panel: null, delivery: null, target: null, targetFault: null, targetRefusal: null };
