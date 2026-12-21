// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
import type { VisitsOptions } from "core/Motion";

/** The tour's gap quality: 1 keeps the auto gap, 0 opens each window as the one before closes. */
export const TOUR_QUALITY = { min: 0, max: 1 } as const;
export const TOUR_JUMP_MAX_MS = 100;

/** A manual jump in ms; 0 (or anything not a positive number) is auto. */
export function normalizeJumpMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, TOUR_JUMP_MAX_MS) : 0;
}

export function normalizeQuality(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(TOUR_QUALITY.max, Math.max(TOUR_QUALITY.min, value)) : TOUR_QUALITY.max;
}

/** The planner's jump options for the tour's settings. */
export function tourJumps(jumpMs: unknown, quality: unknown): Pick<VisitsOptions, "jumpUs" | "quality"> {
  const ms = normalizeJumpMs(jumpMs);
  return { jumpUs: Math.round(ms * 1000), quality: normalizeQuality(quality) };
}

export const TOUR_PREFERENCES = ["multi-fovea", "tour"];
