// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the calibration target's page tells the app about itself, shared by the page
// (app/src/target-page), the TeleCanvas window and whoever captures the target.
// spec: docs/spec/orchestration/orchestrator-runtime.md#target-page

import { DEFAULT_DISPLAY, displayPitch, targetFault, type TargetFault, type TargetLayout, type TargetSpec } from "./target-pattern";

/** Path of the page on the connector's listener. */
export const TARGET_PATH = "/target";
/** The page's name and kind on the connector: `target.show`. */
export const TARGET_PEER = "target";
export const TARGET_KIND = "display";

/** What the browser reads by itself. */
export interface MeasuredDisplay {
  /** The canvas, device px. */
  width: number;
  height: number;
  /** The whole panel as the system drives it, device px. */
  panelWidth: number;
  panelHeight: number;
  devicePixelRatio: number;
  fullscreen: boolean;
  /** One canvas pixel is one device pixel, as far as the browser knows. */
  exact: boolean;
}

/** What the operator types, since no browser can read it; null = left empty. */
export interface EnteredPanel {
  /** Diagonal in inches, or width of the lit area in millimetres. */
  size: number | null;
  unit: "in" | "mm";
  /** The panel's own horizontal resolution from its data sheet, px. */
  nativeWidth: number | null;
}

export const NOTHING_ENTERED: EnteredPanel = { size: null, unit: "in", nativeWidth: null };

/** `scaled`: the system or the browser resamples what the page draws. */
export type DisplayFault = TargetFault | "scaled" | "not_fullscreen";

export interface TargetDescription {
  /** Names the geometry; equal for equal dots and markers, whatever the revision. Null = nothing drawn. */
  layout: string | null;
  /** 0-15, in the corner markers. */
  revision: number;
  /** Drawings since the page was loaded; equal before and after a capture = nothing changed. */
  drawn: number;
  /** Green of a dot over full scale, as a code value. */
  level: number;
  /** `layoutTarget(spec)` repeats the drawing. `pitchMm` comes from `entered`; without a size it is that of a
   *  27 inch panel and `scale` is `baseline`. */
  spec: TargetSpec;
  measured: MeasuredDisplay;
  entered: EnteredPanel;
  faults: DisplayFault[];
}

/** Millimetres per device pixel, and what they rest on. */
export function panelPitch({ panelWidth, panelHeight }: MeasuredDisplay, { size, unit }: EnteredPanel): Pick<TargetSpec, "pitchMm" | "scale"> {
  if (!panelWidth || !panelHeight) return { pitchMm: DEFAULT_DISPLAY.pitchMm, scale: "baseline" };
  if (size === null) return { pitchMm: displayPitch(panelWidth, panelHeight, 27), scale: "baseline" };
  return { pitchMm: unit === "in" ? displayPitch(panelWidth, panelHeight, size) : size / panelWidth, scale: "display" };
}

export function displayFaults(spec: TargetSpec, measured: MeasuredDisplay, { nativeWidth }: EnteredPanel): DisplayFault[] {
  const fault = targetFault(spec), faults: DisplayFault[] = fault ? [fault] : [];
  if (!measured.exact || (nativeWidth !== null && nativeWidth !== measured.panelWidth)) faults.push("scaled");
  if (!measured.fullscreen) faults.push("not_fullscreen");
  return faults;
}

export const layoutName = ({ width, height, dot, cell }: TargetLayout) => `${width}x${height}-${dot}-${cell}`;
