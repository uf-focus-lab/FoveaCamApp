// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The calibration target on a TeleCanvas display: its geometry for one viewer, and which
// frames may be used. Shared by main, which shows it, the windows and whoever captures it.
// spec: docs/spec/application/calibration.md#target-display

import { TARGET_PROVIDER } from "./connector/types";
import { onPanelPixels, svgPixel, type CanvasDescription, type CanvasViewer, type Size } from "./telecanvas-peer";
import { displayPitch, layoutTarget, markerRole, targetFault, targetSvg, type TargetFault, type TargetSpec } from "./target-pattern";

export const TARGET_SHOW = `${TARGET_PROVIDER}.show`;
export const TARGET_DESCRIBE = `${TARGET_PROVIDER}.describe`;
export const TARGET_CLEAR = `${TARGET_PROVIDER}.clear`;

/** From the browser's confirmation to light on the panel; assumed, not measured. */
export const PANEL_DELAY_MS = 100;
/** Diagonal assumed for an uncalibrated display; it only sizes the pattern. */
const ASSUMED_INCH = 27;

/** The target is usable, with less than the display could give. */
export type TargetWarning = "uncalibrated" | "not_fullscreen" | "panel_unset" | "display_scaled";

export interface TargetRequest {
  /** Rough distance to the rig; it only sizes the features. */
  distanceMm: number;
  /** 0-15, in the corner markers. */
  revision: number;
  /** Green of a dot over full scale, as a code value. */
  level: number;
}

export interface ShownTarget {
  /** `layoutTarget(spec)` repeats the drawing. */
  spec: TargetSpec;
  level: number;
  /** How the display was calibrated; `none` with `scale: "baseline"`. */
  method: string;
  viewer: CanvasViewer;
  /** The display's own number for this drawing. */
  drawing: number;
  /** From the call to the display's confirmation. */
  ms: number;
  warnings: TargetWarning[];
}

/** `target_changed`: something else was drawn, or the page resized or recalibrated. `display_covered`: the page's own controls lie over it. */
export type TargetVoid = "target_changed" | "display_covered";

/** `target.describe`. */
export interface TargetState {
  target: ShownTarget | null;
  /** The first reason found since the target was shown; only a new `target.show` ends it. */
  fault: TargetVoid | null;
}

/** The measured pitch of a calibrated display; otherwise a guess whose lengths the rig's baseline corrects. */
export function targetSpec(viewer: CanvasViewer, { distanceMm, revision }: Pick<TargetRequest, "distanceMm" | "revision">): TargetSpec {
  const { w: width, h: height } = viewer.px;
  return {
    width, height, distanceMm, revision,
    ...(viewer.calibrated ? { pitchMm: svgPixel(viewer), scale: "display" as const }
      : { pitchMm: displayPitch(width, height, ASSUMED_INCH), scale: "baseline" as const }),
  };
}

/** Pixel alignment is claimed only of a full-screen page whose device pixels are the panel's own. */
export function targetWarnings(viewer: CanvasViewer, panel: Size | null): TargetWarning[] {
  const warnings: TargetWarning[] = [];
  if (!viewer.calibrated) warnings.push("uncalibrated");
  if (!viewer.fullscreen) warnings.push("not_fullscreen");
  else if (!panel) warnings.push("panel_unset");
  else if (!onPanelPixels(viewer, panel)) warnings.push("display_scaled");
  return warnings;
}

export type TargetDrawing = { fault: TargetFault } | (Omit<ShownTarget, "drawing" | "ms"> & { fault: null; svg: string });

export function drawTarget(viewer: CanvasViewer, panel: Size | null, request: TargetRequest): TargetDrawing {
  const spec = targetSpec(viewer, request), fault = targetFault(spec);
  if (fault) return { fault };
  const { level } = request;
  return {
    fault, spec, level, method: viewer.method, viewer, warnings: targetWarnings(viewer, panel),
    svg: targetSvg(layoutTarget(spec), { unitPerPx: svgPixel(viewer), level }),
  };
}

/** Why a capture of the target is void; null while the display still shows it as it was drawn. */
export function targetVoid({ viewer, drawing }: ShownTarget, now: CanvasDescription): TargetVoid | null {
  const same = now.viewers.find(({ id }) => id === viewer.id);
  if (now.revision !== drawing || !same?.visible || same.px.w !== viewer.px.w || same.px.h !== viewer.px.h
    || same.dpr !== viewer.dpr || same.pxPerMm !== viewer.pxPerMm) return "target_changed";
  return same.overlay ? "display_covered" : null;
}

/** Judges a wide frame by its markers. A fovea frame may show no corner; the wide frame of its pose vouches for it. */
export function wideFrameFault({ spec }: ShownTarget, markerIds: Iterable<number>): "wrong_revision" | "no_corner_marker" | null {
  let seen = false;
  for (const id of markerIds) {
    const role = markerRole(id);
    if (!role) continue;
    if (role.revision !== spec.revision) return "wrong_revision";
    seen = true;
  }
  return seen ? null : "no_corner_marker";
}

/** The first exposure that shows the target may start here. `doneNs`: when `target.show` returned, on the frames' own clock. */
export const firstTargetFrameNs = (doneNs: bigint) => doneNs + BigInt(PANEL_DELAY_MS) * 1_000_000n;
