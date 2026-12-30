// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

export type Point = { x: number; y: number };
export type Rect = Point & { width: number; height: number };

const clamp = (value: number, low: number, size: number) => Math.max(low, Math.min(value, low + size));

/** Where a card's line to `anchor` leaves it: its nearest edge point; null when the card covers the anchor. */
export function leaderStart(card: Rect, anchor: Point): Point | null {
  const start = { x: clamp(anchor.x, card.x, card.width), y: clamp(anchor.y, card.y, card.height) };
  return start.x === anchor.x && start.y === anchor.y ? null : start;
}
