// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MirrorLink's decoder inspector windows size themselves to the instrument row the
// renderer measures.

import { screen, type BrowserWindow, type WebContents } from "electron";
import type { DecoderInspectorLayout } from "@lib/windows";
import { onFrom } from "./ipc";

export function isDecoderInspectorLayout(layout: DecoderInspectorLayout | null | undefined): layout is DecoderInspectorLayout {
  return !!layout && Number.isSafeInteger(layout.snapshotId) && layout.snapshotId > 0 &&
    [layout.preferredWidth, layout.viewportWidth, layout.height, layout.minimumHeight].every(n => Number.isFinite(n) && n > 0) &&
    layout.minimumHeight <= layout.height;
}

type WindowSize = { width: number; height: number };
export type DecoderInspectorFit = {
  snapshotId: number;
  minimumHeight: number;
  maximumHeight: number;
};

/** Fit the instrument row using the measurement for the resulting width. */
export function resolveDecoderInspectorSize(
  layout: DecoderInspectorLayout, current: WindowSize, available: WindowSize, frame: WindowSize,
  previous?: DecoderInspectorFit, seedWidth = false,
) {
  const minimumWidth = Math.min(available.width, Math.ceil(layout.preferredWidth) + frame.width);
  const width = seedWidth ? minimumWidth : Math.max(minimumWidth, Math.min(available.width, current.width));
  // A width adjustment produces another ResizeObserver measurement. Until it
  // arrives, the old row height does not describe the new viewport.
  if (Math.abs(width - frame.width - layout.viewportWidth) > 1)
    return { width, height: Math.min(current.height, available.height), minimumWidth, fit: undefined };

  const maximumHeight = Math.min(available.height, Math.ceil(layout.height) + frame.height);
  const minimumHeight = Math.min(maximumHeight, Math.ceil(layout.minimumHeight) + frame.height);
  const shortened = previous?.snapshotId === layout.snapshotId && current.height < Math.min(previous.maximumHeight, available.height);
  const height = shortened ? Math.max(minimumHeight, Math.min(maximumHeight, current.height)) : maximumHeight;
  return { width, height, minimumWidth, fit: { snapshotId: layout.snapshotId, minimumHeight, maximumHeight } };
}

const fits = new WeakMap<WebContents, (layout: DecoderInspectorLayout) => void>();

export function registerDecoderInspectorIpc(): void {
  onFrom("window:fit-decoder-inspector", (event, layout) => {
    if (isDecoderInspectorLayout(layout)) fits.get(event.sender)?.(layout);
  });
}

export function attachDecoderInspector(win: BrowserWindow): void {
  let fitted: DecoderInspectorFit | undefined;
  let latest: DecoderInspectorLayout | undefined;
  let displayId: number | undefined;
  function apply(layout: DecoderInspectorLayout) {
    if (win.isDestroyed() || (latest && layout.snapshotId < latest.snapshotId)) return;
    const seedWidth = !latest;
    latest = layout;
    const bounds = win.getBounds();
    const content = win.getContentBounds();
    const display = screen.getDisplayMatching(bounds);
    displayId = display.id;
    const work = display.workArea;
    const frame = { width: bounds.width - content.width, height: bounds.height - content.height };
    const { width, height, minimumWidth, fit } = resolveDecoderInspectorSize(layout, bounds, work, frame, fitted, seedWidth);
    const minHeight = Math.min(height, fit?.minimumHeight ?? win.getMinimumSize()[1]);
    const maxHeight = Math.min(work.height, Math.max(height, fit?.maximumHeight ?? win.getMaximumSize()[1]));
    if (fit) fitted = fit;
    const x = Math.max(work.x, Math.min(bounds.x, work.x + work.width - width));
    const y = Math.max(work.y, Math.min(bounds.y, work.y + work.height - height));
    if (bounds.width !== width || bounds.height !== height || bounds.x !== x || bounds.y !== y) {
      win.setMinimumSize(Math.min(bounds.width, minimumWidth), Math.min(bounds.height, minHeight));
      win.setMaximumSize(Math.max(bounds.width, work.width), Math.max(bounds.height, maxHeight));
      win.setBounds({ x, y, width, height });
    }
    win.setMinimumSize(minimumWidth, minHeight);
    win.setMaximumSize(work.width, maxHeight);
  }
  win.on("moved", () => {
    if (latest && screen.getDisplayMatching(win.getBounds()).id !== displayId) apply(latest);
  });
  fits.set(win.webContents, apply);
}
