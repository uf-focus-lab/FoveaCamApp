// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Everything the app knows of a TeleCanvas display on the connector (`@zdv/telecanvas`
// 0.2.0): its name, its commands and what they answer. A renamed field changes only here.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas-peer

import { ConnectorError, type InvokeOptions } from "./connector/types";

export const TELECANVAS_PEER = "telecanvas";
export const CANVAS_DESCRIBE = `${TELECANVAS_PEER}.describe`;
export const CANVAS_CALIBRATION = `${TELECANVAS_PEER}.calibration`;
/** Optional: tells the description in `progress` at once and on every change, until cancelled. One at a time per connection. */
export const CANVAS_WATCH = `${TELECANVAS_PEER}.watch`;
export const CANVAS_SHOW = `${TELECANVAS_PEER}.show`;

export interface Size { w: number; h: number }

/** One browser page that shows the canvas. */
export interface CanvasViewer {
  id: string;
  /** Viewport in device pixels, in CSS pixels, and in millimetres. */
  px: Size;
  css: Size;
  mm: Size;
  dpr: number;
  /** CSS pixels per millimetre; the browser's guess unless `calibrated`. */
  pxPerMm: number;
  calibrated: boolean;
  /** How the scale was found: `ruler`, `card`, `diagonal`, `client`, `unknown` or `none`. */
  method: string;
  visible: boolean;
  fullscreen: boolean;
  /** The page draws its own controls over the canvas; missing = no. */
  overlay?: boolean;
  /** Which display the page is on, if it was told or named; `id` survives a restart. */
  display?: { id: string; name: string } | null;
}

export interface CanvasDescription {
  /** Of the drawing on the canvas; 0 = nothing drawn yet. */
  revision: number;
  viewers: CanvasViewer[];
  /** Id of the largest visible viewer, calibrated ones first; null = none visible. */
  primary: string | null;
}

export interface CanvasShown {
  revision: number;
  /** Ids of the viewers that confirmed. */
  presented: string[];
  /** From the call to the last confirmation, compositor time. */
  ms: number;
}

/** How long a display may take to confirm; below `doneMs`, so its own fault names the viewer. */
const PRESENT_MS = 4_000;
export const SHOW_LIMITS = { ackMs: 2_000, doneMs: PRESENT_MS + 2_000 } satisfies InvokeOptions;
export const WATCH_LIMITS = { ackMs: 2_000, doneMs: 0 } satisfies InvokeOptions;
export const DESCRIBE_LIMITS = { ackMs: 1_000, doneMs: 1_000 } satisfies InvokeOptions;

/** `svg`: inner markup, 1 unit = 1 mm, origin at the viewport's centre, y down. */
export const showArgs = (svg: string, viewer?: string) => ({ svg, presentMs: PRESENT_MS, ...(viewer && { viewer }) });

/** Where a TeleCanvas server answers `describe` to a plain GET. */
export const displayUrl = (serverUrl: string) => new URL("display", serverUrl).href;

const numbers = (...values: unknown[]) => values.every(value => typeof value === "number" && Number.isFinite(value));
const isViewer = (v: CanvasViewer) => typeof v?.id === "string" && numbers(v.px?.w, v.px?.h, v.css?.w, v.css?.h, v.mm?.w, v.mm?.h)
  && numbers(v.dpr, v.pxPerMm) && v.dpr > 0 && v.pxPerMm > 0;

function answer<T>(value: T, ok: boolean, command: string): T {
  if (!ok) throw new ConnectorError("bad_answer", `${command} answered in a form this app does not know.`);
  return value;
}

export function canvasDescription(value: unknown): CanvasDescription {
  const it = value as CanvasDescription;
  return answer(it, numbers(it?.revision) && Array.isArray(it.viewers) && it.viewers.every(isViewer), CANVAS_DESCRIBE);
}

export function canvasShown(value: unknown): CanvasShown {
  const it = value as CanvasShown;
  return answer(it, numbers(it?.revision, it?.ms) && Array.isArray(it.presented), CANVAS_SHOW);
}

export const primaryViewer = ({ viewers, primary }: CanvasDescription) => viewers.find(({ id }) => id === primary) ?? null;

/** Millimetres of the SVG per device pixel, exact for the viewer whether calibrated or not. */
export const svgPixel = ({ pxPerMm, dpr }: CanvasViewer) => 1 / (pxPerMm * dpr);

/** What the app remembers of a display. */
export interface KnownDisplay {
  /** Width of a full-screen page as last calibrated; unlike the scale, it outlasts a change of display mode. */
  widthMm?: number;
  /** Native resolution of its panel, set by the operator. */
  panel?: Size;
}

/** What a page's display is remembered by: its identity, else a full-screen page's pixels, which equal-sized monitors share. Null = not recognizable. */
export const displayKey = ({ px, dpr, fullscreen, display }: CanvasViewer) =>
  display ? `display ${display.id}` : fullscreen ? `${px.w}x${px.h}@${dpr}` : null;

/** One device pixel of the page is one pixel of the panel. The browser cannot see that the system resamples the page, so only the operator's word on the panel settles it. */
export const onPanelPixels = ({ px, css, dpr }: CanvasViewer, panel: Size) =>
  px.w === panel.w && px.h === panel.h && Math.abs(css.w * dpr - px.w) < dpr && Math.abs(css.h * dpr - px.h) < dpr;
