// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the TeleCanvas window shows of the calibration target's display, as plain functions.
// spec: docs/spec/orchestration/orchestrator-runtime.md#target-page

import type { ConnectorPeer, ConnectorState } from "@lib/connector/types";
import { TARGET_KIND, TARGET_PATH, TARGET_PEER, type DisplayFault, type TargetDescription } from "@lib/target-display";
import type { Status } from "@src/ui/status";

export function targetPeer({ peers }: Pick<ConnectorState, "peers">): ConnectorPeer | null {
  return peers.find(({ name, kind }) => name === TARGET_PEER && kind === TARGET_KIND) ?? null;
}

/** Changes whenever the page has something new to describe. */
export function targetKey(peer: ConnectorPeer | null): string {
  return peer ? `${peer.connectedAt} ${peer.commands.find(({ name }) => name === "describe")?.description}` : "";
}

/** Addresses of the page, those another display can reach first. */
export function targetUrls({ urls }: Pick<ConnectorState, "urls">): string[] {
  const local = (url: string) => Number(new URL(url).hostname === "127.0.0.1");
  return urls.map(url => { const { host } = new URL(url); return `http://${host}${TARGET_PATH}`; }).sort((a, b) => local(a) - local(b));
}

const FAULTS: Record<DisplayFault, { state: Status; code: string; title: string }> = {
  panel_small: { state: "fault", code: "panel_small", title: "The window is too small for the target, nothing is drawn" },
  pixels_coarse: { state: "fault", code: "pixels_coarse", title: "The pixels are too coarse for the target, nothing is drawn" },
  scaled: { state: "warning", code: "scaled", title: "The system or the browser scales the picture; use the panel's own resolution" },
  not_fullscreen: { state: "warning", code: "not_fullscreen", title: "The page is not full screen" },
};

export interface TargetReadout {
  state: Status;
  title: string;
  code: string;
  cells: { name: "size" | "ratio" | "pitch" | "revision" | "level"; text: string; title: string }[];
}

export function targetReadout({ connected, target, failure }: { connected: boolean; target: TargetDescription | null; failure: string | null }): TargetReadout {
  const cell = (name: TargetReadout["cells"][number]["name"], text: string | null | undefined, title: string) => ({ name, text: text ?? "—", title });
  const { measured, entered, spec } = target ?? {};
  const typed = entered?.size != null;
  const cells = [
    cell("size", measured && `${measured.width}×${measured.height}`, "Device pixels of the page, read by the browser"),
    cell("ratio", measured && `×${Number(measured.devicePixelRatio.toFixed(2))}`, "Pixel ratio, read by the browser"),
    cell("pitch", spec && (typed ? `${spec.pitchMm.toFixed(4)} mm` : "baseline"), !spec ? "Pixel pitch"
      : typed ? `Pixel pitch from the panel size typed on the display: ${entered!.size} ${entered!.unit}` : "No panel size typed on the display; lengths come from the rig's baseline"),
    cell("revision", target && `r${target.revision}`, "Pattern revision, in the corner markers"),
    cell("level", target && `${Math.round(target.level * 100)}%`, "Green of the dots"),
  ];
  if (failure) return { state: "fault", title: failure, code: "no_answer", cells };
  if (!connected) return { state: "idle", title: "No display has the page open", code: "", cells };
  if (!target) return { state: "pending", title: "Asking the display", code: "", cells };
  const [first] = target.faults;
  return first ? { ...FAULTS[first], title: target.faults.map(fault => FAULTS[fault].title).join("\n"), cells } : { state: "ok", title: "The display shows the target", code: "", cells };
}
