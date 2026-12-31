// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the settings show of the TeleCanvas display, as plain functions.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas-readout

import type { ConnectorState } from "@lib/connector/types";
import type { TargetVoid, TargetWarning } from "@lib/target-display";
import { teleCanvasDialUrl, type CanvasStatus, type TeleCanvasTarget } from "@lib/telecanvas";
import { onPanelPixels, primaryViewer } from "@lib/telecanvas-peer";
import { dialStatus } from "@src/connector/model";
import type { Status } from "@src/ui/status";

export interface Cell { name: string; text: string; title: string }
export interface ReadoutRow {
  state: Status;
  /** The reason, in one word; empty while all is well. */
  code: string;
  title: string;
  cells: Cell[];
}

export interface Shown {
  target: TeleCanvasTarget;
  canvas: CanvasStatus;
  connector: ConnectorState;
}

export const connectorOff = ({ activity }: ConnectorState) => activity === "disabled";

const cell = (name: string, title: string, text?: string | null): Cell => ({ name, title, text: text ?? "—" });
const rounded = (value: number, digits: number) => String(Number(value.toFixed(digits)));

type Reason = Omit<ReadoutRow, "cells">;
/** The first reason decides; the others follow in the tooltip. */
const first = (reasons: Reason[], well: Reason): Reason =>
  reasons.length ? { ...reasons[0]!, title: reasons.map(({ title }) => title).join("\n") } : well;

/** One word for why a server of the app does not listen. */
export const listenCode = (error: string) => /already in use/.test(error) ? "EADDRINUSE"
  : error.match(/\bE[A-Z]{3,}\b/)?.[0] ?? (/restarting/.test(error) ? "restarting" : "listen_failed");

const WORDS: Record<string, string> = { EADDRINUSE: "port in use" };
/** A code as it is read; the code itself stands in the title where the words are others. */
export const codeWords = (code: string) => WORDS[code] ?? code.replaceAll("_", " ");
export const codeTitle = (code: string, title: string) => code in WORDS ? `${title}\n${code}` : title;

/** Why no display is connected yet. */
function connection({ target, connector }: Shown): Reason {
  const { mode, url } = target, dialled = teleCanvasDialUrl(target);
  if (mode === "host") return { state: "idle", code: "put_only", title: "The app's own server takes the canvas but reports no display" };
  if (mode === "client" && !url) return { state: "idle", code: "off", title: "No server set" };
  if (mode === "client" && !dialled) return { state: "fault", code: "bad_address", title: `Not an address: ${url}` };
  // A page has no other way in; a server still gets the canvas by PUT.
  const state = mode === "page" ? "fault" : "warning";
  if (connector.error) return { state, code: listenCode(connector.error), title: `The connector does not listen: ${connector.error}` };
  if (connectorOff(connector)) return { state, code: "connector_off", title: mode === "page"
    ? "A page can connect only while the connector is on" : "The display reports and confirms only over the connector" };
  if (mode === "page") return { state: "idle", code: "waiting", title: "No page has connected" };
  const dial = connector.dials.find(({ url }) => url === dialled);
  if (dial?.fault) return { state: dialStatus(dial), code: dial.fault.code, title: `${dial.fault.message}\nMeanwhile the canvas is PUT to the server.` };
  return { state: "pending", code: "connecting", title: `Connecting to ${dialled}` };
}

export function displayRow(shown: Shown): ReadoutRow {
  const { connected, display, displayFault } = shown.canvas, viewer = display && primaryViewer(display);
  const cells = [
    cell("viewers", "Pages that show the canvas", display && `×${display.viewers.length}`),
    cell("px", `Device pixels of the largest page, as its browser counts them${viewer?.display ? ` · ${viewer.display.name}` : ""}`, viewer && `${viewer.px.w}×${viewer.px.h}`),
    cell("mm", viewer?.calibrated === false ? "Its size, guessed by the browser" : viewer ? `Its size · calibrated by ${viewer.method}` : "Its size", viewer && `${viewer.calibrated ? "" : "~"}${Math.round(viewer.mm.w)}×${Math.round(viewer.mm.h)} mm`),
    cell("density", "Device pixels per millimetre", viewer && `${viewer.calibrated ? "" : "~"}${rounded(viewer.pxPerMm * viewer.dpr, 2)}/mm`),
    cell("method", "How the display's scale was calibrated", viewer && viewer.method),
  ];
  const reasons: Reason[] = [];
  if (displayFault) reasons.push({ state: "fault", code: displayFault.code, title: displayFault.message });
  if (!connected) reasons.push(connection(shown));
  if (display && !display.viewers.length) reasons.push({ state: "warning", code: "no_viewer", title: "No page has the TeleCanvas open" });
  else if (display && !viewer) reasons.push({ state: "warning", code: "hidden", title: "Every page of the display is hidden" });
  if (viewer?.overlay) reasons.push({ state: "warning", code: "covered", title: "The page's own controls lie over the canvas" });
  if (viewer?.calibrated === false) reasons.push({ state: "warning", code: "uncalibrated", title: "Millimetres are a guess: calibrate the scale on the display" });
  const { title, ...row } = first(reasons, display ? { state: "ok", code: "", title: "The display is connected and calibrated" }
    : { state: "pending", code: "asking", title: "Asking the display" });
  return { ...row, title: viewer?.display ? `${viewer.display.name}\n${title}` : title, cells };
}

/** Whether the page's pixels are the panel's own. */
export function panelRow({ canvas: { display, panel } }: Shown): ReadoutRow {
  const viewer = display && primaryViewer(display);
  if (!viewer) return { state: "idle", code: "", title: "No display yet", cells: [] };
  const shown = `${viewer.px.w}×${viewer.px.h}`;
  if (!viewer.fullscreen) return { state: "warning", code: "windowed", title: WARNINGS.not_fullscreen.title, cells: [] };
  if (!panel) return { state: "warning", code: "panel_unset", title: `The page draws ${shown}; set the panel's own resolution to know whether the system rescales it`, cells: [] };
  return onPanelPixels(viewer, panel) ? { state: "ok", code: "", title: "One pixel of the page is one pixel of the panel", cells: [] }
    : { state: "warning", code: "display_scaled", title: `The page draws ${shown} and the system rescales it to the panel: choose a display mode that draws the panel's own pixels`, cells: [] };
}

export function drawingRow({ target, canvas: { delivery, display, connected } }: Shown): ReadoutRow {
  const cells = [
    cell("revision", "Last drawing the display confirmed", delivery?.revision != null ? `r${delivery.revision}` : connected && display ? `r${display.revision}` : null),
    cell("latency", delivery?.route === "put" ? "From sending to the server's answer" : "From sending to the display's confirmation", delivery?.ms != null ? `${Math.round(delivery.ms)} ms` : null),
  ];
  if (!delivery) return { state: "idle", code: "", title: "Nothing sent yet", cells };
  const { fault, route } = delivery;
  if (fault) return { state: ["no_viewer", "not_presented", "busy"].includes(fault.code) ? "warning" : "fault", code: fault.code, title: fault.message, cells };
  // The app's own server has no other way; a display that should confirm and does not is a loss.
  if (route === "put") return { state: target.mode === "host" ? "idle" : "warning", code: "unconfirmed", title: "The server stored it; nothing tells whether a display shows it", cells };
  return { state: "ok", code: "", title: "The display shows the newest canvas", cells };
}

const VOID: Record<TargetVoid, string> = {
  target_changed: "The display changed since the target was drawn: show it again",
  display_covered: "The page's own controls lay over the target: show it again",
};
const WARNINGS: Record<TargetWarning, { code: string; title: string }> = {
  uncalibrated: { code: "uncalibrated", title: "Lengths come from the rig's baseline: the display is not calibrated" },
  panel_unset: { code: "panel_unset", title: "The panel's own resolution is not set, so the target may be rescaled" },
  display_scaled: { code: "display_scaled", title: "The system rescales the target to the panel" },
  not_fullscreen: { code: "windowed", title: "The page is not full screen" },
};

/** What stops `target.show` now, known without trying; null = try it. */
export function targetHindrance({ canvas: { connected, display } }: Shown): Reason | null {
  if (!connected) return { state: "idle", code: "no_display", title: "Needs a TeleCanvas display on the connector" };
  if (!display || display.primary) return null;
  return display.viewers.length ? { state: "idle", code: "not_presented", title: "Every page of the display is hidden" }
    : { state: "idle", code: "no_viewer", title: "No page has the TeleCanvas open" };
}

export function targetRow(shown: Shown): ReadoutRow {
  const { target, targetFault, targetRefusal } = shown.canvas, hindrance = targetHindrance(shown);
  const cells = [
    cell("revision", "Target revision, in the corner markers", target && `r${target.spec.revision}`),
    cell("scale", target?.spec.scale === "baseline" ? "Lengths from the rig's baseline" : "Display pixel pitch", target && (target.spec.scale === "baseline" ? "baseline" : `${target.spec.pitchMm.toFixed(4)} mm`)),
  ];
  if (targetFault) return { state: "fault", code: targetFault, title: VOID[targetFault], cells };
  if (targetRefusal) return { state: "fault", code: targetRefusal.code, title: targetRefusal.message, cells };
  if (hindrance) return { ...hindrance, cells };
  if (!target) return { state: "idle", code: "", title: "The display shows the app's canvas", cells };
  const warnings = target.warnings.map((warning): Reason => ({ state: "warning", ...WARNINGS[warning] }));
  return { ...first(warnings, { state: "ok", code: "", title: "The display shows the calibration target" }), cells };
}
