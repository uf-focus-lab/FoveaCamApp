// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Every state of the TeleCanvas settings, for the preview page and its tests.

import type { ConnectorDial, ConnectorState } from "@lib/connector/types";
import { drawTarget, type ShownTarget } from "@lib/target-display";
import { IDLE_TELECANVAS_STATUS, NO_CANVAS, teleCanvasDialUrl, type CanvasStatus, type TeleCanvasStatus, type TeleCanvasTarget } from "@lib/telecanvas";
import type { CanvasViewer, Size } from "@lib/telecanvas-peer";
import { NO_CONNECTOR } from "@src/connector/model";

export interface CanvasState {
  target: TeleCanvasTarget; host: TeleCanvasStatus; canvas: CanvasStatus; connector: ConnectorState; showing: boolean;
}

const server: TeleCanvasTarget = { mode: "client", url: "http://192.168.1.60:8100/", port: 8100 };
const page: TeleCanvasTarget = { ...server, mode: "page" };
const own: TeleCanvasTarget = { ...server, mode: "host" };

const connector = (scope: "local" | "lan", dial?: Partial<ConnectorDial>): ConnectorState => ({
  ...NO_CONNECTOR, config: { enabled: true, scope, port: 17420, dial: [] }, activity: "idle",
  urls: ["127.0.0.1", ...(scope === "lan" ? ["192.168.1.20", "169.254.41.7"] : [])].map(host => `ws://${host}:17420/connect`),
  dials: dial ? [{ url: teleCanvasDialUrl(server)!, owner: "telecanvas", state: "connected", fault: null, name: "telecanvas", ...dial }] : [],
});

export const viewer = (more: Partial<CanvasViewer> = {}): CanvasViewer => {
  const it = {
    id: "v1", px: { w: 3840, h: 2160 }, css: { w: 1920, h: 1080 }, dpr: 2, pxPerMm: 1920 / 597.73,
    calibrated: true, method: "ruler", visible: true, fullscreen: true, ...more,
  };
  return { ...it, mm: { w: it.css.w / it.pxPerMm, h: it.css.h / it.pxPerMm } };
};
const PORT_TAKEN: ConnectorState = { ...NO_CONNECTOR, config: { ...NO_CONNECTOR.config, enabled: true }, error: "Port 17420 is already in use" };
const PANEL: Size = { w: 3840, h: 2160 };
const display = (...viewers: CanvasViewer[]): Partial<CanvasStatus> =>
  ({ connected: true, panel: PANEL, display: { revision: 7, viewers, primary: viewers.find(v => v.visible)?.id ?? null }, delivery: { route: "show", revision: 7, ms: 38, fault: null } });
function target(on: CanvasViewer, drawing = 7): ShownTarget {
  const drawn = drawTarget(on, PANEL, { distanceMm: 1500, revision: 3, level: 1 });
  if (drawn.fault) throw new Error(drawn.fault);
  const { svg: _svg, fault: _fault, ...shown } = drawn;
  return { ...shown, drawing, ms: 41 };
}
const put = { route: "put" as const, revision: null, ms: 6, fault: null };
const guessed = viewer({ calibrated: false, method: "none", pxPerMm: 96 / 25.4 });
const windowed = viewer({ css: { w: 1700, h: 940 }, px: { w: 3400, h: 1880 }, fullscreen: false });
const scaled = viewer({ css: { w: 2048, h: 1152 }, px: { w: 4096, h: 2304 }, pxPerMm: 2048 / 597.73 });

const state = (more: Partial<Omit<CanvasState, "canvas">> & { canvas?: Partial<CanvasStatus> }): CanvasState =>
  ({ target: server, host: IDLE_TELECANVAS_STATUS, connector: connector("lan", {}), showing: false, ...more, canvas: { ...NO_CANVAS, ...more.canvas } });

export const STATES: Record<string, CanvasState> = {
  "No server": state({ target: { ...server, url: "" }, connector: NO_CONNECTOR }),
  "Connector off, server gets PUT": state({ connector: NO_CONNECTOR, canvas: { delivery: put } }),
  "Older server, PUT only": state({ connector: connector("lan", { state: "error", name: null, fault: { code: "not_a_connector", message: "The server answers HTTP 404, not a connector." } }), canvas: { delivery: put } }),
  "Server down": state({ connector: connector("lan", { state: "error", name: null, fault: { code: "unreachable", message: "connect ECONNREFUSED 192.168.1.60:8100" } }), canvas: { delivery: { route: "put", revision: null, ms: null, fault: { code: "put_failed", message: "fetch failed" } } } }),
  "Connecting, size read by GET": state({ connector: connector("lan", { state: "connecting", name: null }), canvas: { ...display(viewer()), connected: false, delivery: put } }),
  "Connected, no viewer": state({ canvas: { ...display(), delivery: { route: "show", revision: null, ms: null, fault: { code: "no_viewer", message: "No viewer is connected." } } } }),
  "Connected, hidden": state({ canvas: { ...display(viewer({ visible: false })), delivery: { route: "show", revision: null, ms: null, fault: { code: "not_presented", message: "Every viewer is hidden." } } } }),
  "Connected, calibrated": state({ canvas: display(viewer(), viewer({ id: "v2" })) }),
  "Not calibrated": state({ canvas: display(guessed) }),
  "Rescaled by the system": state({ canvas: display(scaled) }),
  "Bad address": state({ target: { ...server, url: "ftp://tv/" }, connector: NO_CONNECTOR }),
  "Connector cannot listen": state({ connector: PORT_TAKEN, canvas: { delivery: put } }),
  "Page, connector cannot listen": state({ target: page, connector: PORT_TAKEN }),
  "Covered and not calibrated": state({ canvas: display({ ...guessed, overlay: true }) }),
  "Covered, no target": state({ canvas: display(viewer({ overlay: true })) }),
  "Unreachable, not calibrated": state({ connector: connector("lan", { state: "error", name: null, fault: { code: "unreachable", message: "connect ETIMEDOUT 192.168.1.60:8100" } }), canvas: { ...display(guessed), connected: false, delivery: put } }),
  "In a window, no target": state({ canvas: display(windowed) }),
  "Unlisted panel, named display": state({ canvas: { ...display(viewer({ px: { w: 3000, h: 2000 }, css: { w: 1500, h: 1000 }, pxPerMm: 1500 / 285, display: { id: "d1", name: "Workshop panel" } })), panel: { w: 3000, h: 2000 } } }),
  "Panel not set": state({ canvas: { ...display(viewer({ method: "client" })), panel: null } }),
  "Covered by the page's controls": state({ canvas: { ...display(viewer({ overlay: true })), target: target(viewer()), targetFault: "display_covered" } }),
  "Display does not answer": state({ canvas: { ...display(viewer()), displayFault: { code: "no_ack", message: "No acknowledgement within 1000 ms." }, delivery: { route: "show", revision: null, ms: null, fault: { code: "timeout", message: "Acknowledged but not completed within 6000 ms." } } } }),
  "Page, connector off": state({ target: page, connector: NO_CONNECTOR }),
  "Page, waiting": state({ target: page, connector: connector("local") }),
  "Page, connected": state({ target: page, connector: connector("lan"), canvas: display(viewer({ method: "card" })) }),
  "This app's server": state({ target: own, host: { mode: "host", listening: true, port: 8100, urls: ["http://localhost:8100/", "http://192.168.1.20:8100/"], error: null }, canvas: { delivery: put } }),
  "This app's server, port taken": state({ target: own, host: { mode: "host", listening: false, port: 8100, urls: [], error: "listen EADDRINUSE: address already in use :::8100" }, canvas: { delivery: { route: "put", revision: null, ms: null, fault: { code: "put_failed", message: "fetch failed" } } } }),
  "Showing the target": state({ showing: true, canvas: display(viewer()) }),
  "Target shown": state({ canvas: { ...display(viewer()), target: target(viewer()) } }),
  "Target, baseline scale": state({ canvas: { ...display(guessed), target: target(guessed) } }),
  "Target rescaled": state({ canvas: { ...display(scaled), target: target(scaled) } }),
  "Target in a window": state({ canvas: { ...display(windowed), target: target(windowed) } }),
  "Target replaced": state({ canvas: { ...display(viewer()), target: target(viewer(), 6), targetFault: "target_changed" } }),
  "Target refused": state({ canvas: { ...display(viewer()), targetRefusal: { code: "panel_small", message: "The display is too small for this distance." } } }),
};
