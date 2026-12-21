// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
import type { VisitsOptions } from "core/Motion";

/** The tour's jump quality: 1 keeps the auto jump, lower ones jump quicker. */
export const TOUR_QUALITY = { min: 0.1, max: 1 } as const;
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
type TourPreferences = { tour_jump_ms?: number; tour_quality?: number };
type TourState = { tour_jump_ms: number; tour_quality: number };
interface TourSession {
  state: TourState;
  setState<K extends keyof TourState>(key: K, value: TourState[K]): void;
  onState(fn: (key: string, value: unknown) => void): unknown;
}
interface TourStore {
  read(path: string[], fallback: TourPreferences): Promise<unknown>;
  update(path: string[], fields: TourPreferences): Promise<void>;
}

/** Loads the tour's jump settings and saves each edit, normalized. */
export async function persistTourJumps(s: TourSession, store: TourStore): Promise<void> {
  const edited = new Set<string>();
  s.onState((key, value) => {
    if (key !== "tour_jump_ms" && key !== "tour_quality") return;
    edited.add(key);
    const normal = key === "tour_jump_ms" ? normalizeJumpMs(value) : normalizeQuality(value);
    if (normal !== value) s.setState(key, normal);
    void store.update(TOUR_PREFERENCES, { [key]: normal }).catch(() => {});
  });
  const saved = await store.read(TOUR_PREFERENCES, {}).catch(() => ({})) as TourPreferences;
  if (!edited.has("tour_jump_ms") && saved.tour_jump_ms !== undefined)
    s.setState("tour_jump_ms", normalizeJumpMs(saved.tour_jump_ms));
  if (!edited.has("tour_quality") && saved.tour_quality !== undefined)
    s.setState("tour_quality", normalizeQuality(saved.tour_quality));
}
