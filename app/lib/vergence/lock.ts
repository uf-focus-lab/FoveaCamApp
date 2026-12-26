// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// spec: docs/spec/application/disparity-scope.md#lock

import type { VergenceResult } from "core/Tracker";

/** Whether both eyes stand on the target, and if not, why. */
export type VergenceLock = "locked" | "hunting" | "ambiguous" | "low-score" | "stale" | "not-following" | "held";

/** A loop that brings no pair for this long is stale. */
export const LOCK_STALE_MS = 500;

export function lockOf({ verdict, settled }: Pick<VergenceResult, "verdict" | "settled">): VergenceLock {
  switch (verdict) {
    case "stepped": case "confirming": return settled ? "locked" : "hunting";
    case "low score": return "low-score";
    case "not following": return "not-following";
    case "skewed": return "stale";
    default: return verdict;
  }
}
