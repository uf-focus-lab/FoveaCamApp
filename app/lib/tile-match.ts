// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a session asks of the tile-match kernel and what it answers. Core-free.
// spec: docs/spec/orchestration/vision.md#tile-match

import type { Point2d } from "core/Geometry";

/** Matching px per wide px: fovea detail the wide view cannot show is averaged away, sub-pixel peaks stay. */
export const WIDE_SCALE = 3;

export interface TileMatchRequest {
  /** Echoed by every answer; a new number starts a new request. */
  epoch: number;
  /** Fovea and wide frames dropped first, so that none exposed before the request counts. */
  skip: number;
  /** Fovea frames to answer; the kernel then idles. */
  frames: number;
  /** Fovea frame to upright fovea frame (row-major 3×3), native px. */
  homography: number[];
  /** Wide px, native, between which the fovea's frame center is searched. */
  look: { x: [number, number]; y: [number, number] };
  /** Take out of the fovea the light it showed in every request so far: it does not come over the mirror. */
  still?: boolean;
  /** Also match the lattice tiles inside the fovea. */
  tiles: boolean;
}

export interface TileMatch {
  /** Lattice point: the same number names the same wide pixel in both eyes. */
  id: number;
  /** Tile center, undistorted wide px. */
  wide: Point2d;
  /** The same point in the upright fovea frame, native px. */
  fovea: Point2d;
  score: number;
}

export interface TileMatchAnswer {
  epoch: number;
  /** The whole fovea in the wide view: its frame center, wide px; null without a peak inside `look`. */
  frame: { at: Point2d; score: number; second: number } | null;
  tiles: TileMatch[];
}
