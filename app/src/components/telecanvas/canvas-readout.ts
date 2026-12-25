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

/** Why no display answers yet. */
function connection({ target, connector }: Shown): Omit<ReadoutRow, "cells"> {
  if (target.mode === "host") return { state: "idle", code: "", title: "The app's own server does not report its display" };
  if (connector.error) return { state: "fault", code: "connector", title: connector.error };
  if (target.mode === "client" && !target.url) return { state: "idle", code: "", title: "No server set" };
  if (connectorOff(connector)) return target.mode === "page"
    ? { state: "fault", code: "connector off", title: "A page can connect only while the connector is on" }
    : { state: "idle", code: "connector off", title: "The display reports and confirms only over the connector" };
  if (target.mode === "page") return { state: "idle", code: "waiting", title: "No page has connected" };
  const url = teleCanvasDialUrl(target), dial = connector.dials.find(d => d.url === url);
  if (!url) return { state: "fault", code: "bad address", title: "This is not an address" };
  if (dial?.fault) return { state: dialStatus(dial), code: dial.fault.code, title: `${dial.fault.message}\nMeanwhile the canvas is PUT to the server.` };
  return { state: "pending", code: "", title: `Connecting to ${url}` };
}

export function displayRow(shown: Shown): ReadoutRow {
  const { connected, display, displayFault } = shown.canvas, viewer = display && primaryViewer(display);
  const cells = [
    cell("viewers", "Pages that show the canvas", display && `×${display.viewers.length}`),
    cell("px", "Device pixels of the largest page, as its browser counts them", viewer && `${viewer.px.w}×${viewer.px.h}`),
    cell("mm", viewer?.calibrated === false ? "Its size, guessed by the browser" : viewer ? `Its size · calibrated by ${viewer.method}` : "Its size", viewer && `${viewer.calibrated ? "" : "~"}${Math.round(viewer.mm.w)}×${Math.round(viewer.mm.h)} mm`),
    cell("density", "Device pixels per millimetre", viewer && `${viewer.calibrated ? "" : "~"}${rounded(viewer.pxPerMm * viewer.dpr, 2)}/mm`),
    cell("method", "How the display's scale was calibrated", viewer && viewer.method),
  ];
  if (displayFault) return { state: "fault", code: displayFault.code, title: displayFault.message, cells };
  if (!display) return connected ? { state: "pending", code: "", title: "Asking the display", cells } : { ...connection(shown), cells };
  if (!viewer) return { state: "warning", cells, ...(display.viewers.length
    ? { code: "hidden", title: "Every page of the display is hidden" } : { code: "no_viewer", title: "No page has the TeleCanvas open" }) };
  if (!viewer.calibrated) return { state: "warning", code: "uncalibrated", title: "Millimetres are a guess: calibrate the scale on the display", cells };
  if (viewer.overlay) return { state: "warning", code: "covered", title: "The page's own controls lie over the canvas", cells };
  return connected ? { state: "ok", code: "", title: "The display is connected and calibrated", cells }
    : { ...connection(shown), cells };
}

/** Whether the page's pixels are the panel's own. */
export function panelRow({ canvas: { display, panel } }: Shown): ReadoutRow {
  const viewer = display && primaryViewer(display);
  if (!viewer) return { state: "idle", code: "", title: "No display yet", cells: [] };
  const shown = `${viewer.px.w}×${viewer.px.h}`;
  if (!viewer.fullscreen) return { state: "idle", code: "windowed", title: WARNINGS.not_fullscreen.title, cells: [] };
  if (!panel) return { state: "idle", code: "panel_unset", title: `The page draws ${shown}; set the panel's own resolution to know whether the system rescales it`, cells: [] };
  return onPanelPixels(viewer, panel) ? { state: "ok", code: "", title: "One pixel of the page is one pixel of the panel", cells: [] }
    : { state: "warning", code: "display_scaled", title: `The page draws ${shown} and the system rescales it to the panel: choose a display mode that draws the panel's own pixels`, cells: [] };
}

export function drawingRow({ canvas: { delivery, display, connected } }: Shown): ReadoutRow {
  const cells = [
    cell("revision", "Last drawing the display confirmed", delivery?.revision != null ? `r${delivery.revision}` : connected && display ? `r${display.revision}` : null),
    cell("latency", delivery?.route === "put" ? "From sending to the server's answer" : "From sending to the display's confirmation", delivery?.ms != null ? `${Math.round(delivery.ms)} ms` : null),
  ];
  if (!delivery) return { state: "idle", code: "", title: "Nothing sent yet", cells };
  const { fault, route } = delivery;
  if (fault) return { state: ["no_viewer", "not_presented", "busy"].includes(fault.code) ? "warning" : "fault", code: fault.code, title: fault.message, cells };
  if (route === "put") return { state: "idle", code: "unconfirmed", title: "The server stored it; nothing tells whether a display shows it", cells };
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

export function targetRow({ canvas: { connected, target, targetFault } }: Shown, failure: string | null): ReadoutRow {
  const cells = [
    cell("revision", "Target revision, in the corner markers", target && `r${target.spec.revision}`),
    cell("scale", target?.spec.scale === "baseline" ? "Lengths from the rig's baseline" : "Display pixel pitch", target && (target.spec.scale === "baseline" ? "baseline" : `${target.spec.pitchMm.toFixed(4)} mm`)),
  ];
  if (failure) return { state: "fault", code: "failed", title: failure, cells };
  if (!connected) return { state: "idle", code: "", title: "Needs a TeleCanvas display on the connector", cells };
  if (!target) return { state: "idle", code: "", title: "The display shows the app's canvas", cells };
  if (targetFault) return { state: "fault", code: targetFault, title: VOID[targetFault], cells };
  const [first] = target.warnings;
  return first ? { state: "warning", code: WARNINGS[first].code, title: target.warnings.map(w => WARNINGS[w].title).join("\n"), cells }
    : { state: "ok", code: "", title: "The display shows the calibration target", cells };
}
