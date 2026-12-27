// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Split-tracking's tile geometry, gains and limits, free of the addon and of Vue.
// The servo itself is native (core/include/EyeServo.h).

import type { Point2d, Rect, Size } from "core/Geometry";

// ---- shared types (single source; re-exported by contract.ts) ---------------

// NB: `type` aliases (not `interface`) — object type aliases carry an implicit
// index signature, so these satisfy the contract framework's `Serializable`
// state/telemetry constraint when `contract.ts` re-imports them.

/** Tracker-template / annotation tile, in fovea image pixels. */
export type TileSize = {
  w: number;
  h: number;
};

/** Per-axis PID gains for the per-eye servo (applied identically to x & y). */
export type PidGains = {
  kp: number;
  ki: number;
  kd: number;
};

// ---- tunables ----------------------------------------------------------------

/** Default square tile edge (px) — the 512² template annotated in the view. */
export const DEFAULT_TILE = 512;
/** The smallest tile edge the session takes (px). */
export const SMALLEST_TILE = 16;
/** Drawer clamp: smallest usable tile edge (px). */
export const MIN_TILE = 64;
/** Drawer clamp: largest usable tile edge (px). */
export const MAX_TILE = 1024;

/**
 * Starting gains of the per-eye servo. Each result's error is measured from
 * where the modelled mirror pointed when its frame was exposed; half the
 * correction per result stays stable when a frame is credited to a mirror one
 * aim ahead of the real one.
 */
export const DEFAULT_GAINS: PidGains = { kp: 0.5, ki: 0, kd: 0 };

// ---- geometry ----------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Arm ROI centered on `center`, then SHIFTED (never shrunk) to lie fully inside
 * `[0,0,frame]`. If the tile is larger than the frame on an axis, that axis is
 * clamped to the frame extent and centered (origin 0). Rounds to integer px.
 * Postcondition (the `arm()` precondition): `0 ≤ x`, `0 ≤ y`,
 * `x+width ≤ frame.width`, `y+height ≤ frame.height` — never partial/negative.
 */
export function tileRect(center: Point2d, tile: TileSize, frame: Size): Rect {
  const fw = Math.round(frame.width);
  const fh = Math.round(frame.height);
  // Clamp the tile to the frame (oversize → frame extent), then shift-to-fit.
  const width = Math.min(Math.round(tile.w), fw);
  const height = Math.min(Math.round(tile.h), fh);
  const x = clamp(Math.round(center.x - width / 2), 0, fw - width);
  const y = clamp(Math.round(center.y - height / 2), 0, fh - height);
  return { x, y, width, height };
}
