// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Where a popup window goes, and whether a click opens it, as plain functions.
// spec: docs/spec/application/shared-ui.md#connector

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };

const MARGIN = 8;
/** A click on the plug takes the focus first, which closes the popup: that click closes it and no more. */
const SAME_CLICK_MS = 300;
export const reopens = (dismissedAt: number, now: number): boolean => now - dismissedAt >= SAME_CLICK_MS;

export function validSize(value: unknown): Size | null {
  const { width, height } = (value ?? {}) as Partial<Size>;
  return Number.isInteger(width) && Number.isInteger(height) && width! > 0 && height! > 0 ? { width: width!, height: height! } : null;
}

/** Centred under the anchor, whole and inside the display's work area. */
export function popupBounds(anchor: Point, size: Size, area: Point & Size): Point & Size {
  const width = Math.min(size.width, area.width - 2 * MARGIN), height = Math.min(size.height, area.height - 2 * MARGIN);
  const within = (wanted: number, start: number, room: number, taken: number) =>
    Math.round(Math.max(start + MARGIN, Math.min(wanted, start + room - taken - MARGIN)));
  return { x: within(anchor.x - width / 2, area.x, area.width, width), y: within(anchor.y, area.y, area.height, height), width, height };
}
