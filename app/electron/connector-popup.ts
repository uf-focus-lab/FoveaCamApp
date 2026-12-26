// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The Connector window as a popup: it opens under the plug that was clicked, on that
// window's display, keeps its size and closes when it loses the focus unless pinned.
// spec: docs/spec/application/shared-ui.md#connector

import { BrowserWindow, screen, type Rectangle } from "electron";
import { wireDecode, wireEncode } from "@lib/store-codec";
import { WINDOWS } from "@lib/windows";
import { popupBounds, reopens, validSize, type Point, type Size } from "./popup-placement";
import type { StoreMain } from "./store-main";

export const POPUP_DOCUMENT = "connector-window";
const TITLE_BAR_HEIGHT = 40;

/** Windows whose own dialog has the focus. */
const held = new WeakSet<BrowserWindow>();
export async function holdOpen<T>(win: BrowserWindow, dialog: () => Promise<T>): Promise<T> {
  held.add(win);
  try {
    return await dialog();
  } finally {
    held.delete(win);
  }
}

/** `at` is what the page says of its plug, in its own pixels; nonsense falls back to the title bar's end. */
function anchorOf(opener: BrowserWindow | null, at?: Partial<Point>): Point {
  if (!opener) {
    const { x, y, width } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    return { x: x + width / 2, y };
  }
  const { x, y, width, height } = opener.getContentBounds(), zoom = opener.webContents.getZoomFactor();
  const left = Number(at?.x) * zoom, top = Number(at?.y) * zoom;
  return left >= 0 && left <= width && top >= 0 && top <= height
    ? { x: x + left, y: y + top } : { x: x + width, y: y + TITLE_BAR_HEIGHT };
}

export function createConnectorPopup({ storeMain, show }: { storeMain: StoreMain; show(bounds: Rectangle): void }) {
  const { width, height } = WINDOWS.connector.bounds;
  let size: Size | undefined;
  let current: BrowserWindow | undefined;
  let dismissedAt = -Infinity;

  async function readSize(): Promise<Size> {
    const stored = await storeMain.readOnce([POPUP_DOCUMENT], wireEncode({ width, height })).then(wireDecode).catch(() => null);
    return validSize(stored) ?? { width, height };
  }

  async function open(opener: BrowserWindow | null, at?: Partial<Point>): Promise<void> {
    if (!reopens(dismissedAt, Date.now())) return;
    const anchor = anchorOf(opener, at), display = screen.getDisplayNearestPoint(anchor);
    size ??= await readSize();
    const bounds = popupBounds(anchor, size, display.workArea);
    if (current && screen.getDisplayMatching(current.getBounds()).id !== display.id) current.setBounds(bounds);
    show(bounds);
  }

  function attach(win: BrowserWindow): void {
    current = win;
    win.on("blur", () => {
      if (win.isAlwaysOnTop() || held.has(win)) return;
      dismissedAt = Date.now();
      win.close();
    });
    let resized: Size | undefined;
    win.on("resize", () => {
      const [width, height] = win.getSize() as [number, number];
      resized = { width, height };
    });
    // A page that closes itself emits no `close`.
    win.on("closed", () => {
      current = undefined;
      if (!resized) return;
      size = resized;
      void storeMain.write([POPUP_DOCUMENT], size).catch((error) => console.error("[connector] window size not kept:", error));
    });
  }

  return { open, attach };
}
