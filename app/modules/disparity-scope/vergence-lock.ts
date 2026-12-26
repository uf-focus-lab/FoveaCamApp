// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { VergenceLock } from "@lib/vergence/lock";
import type { Status } from "@src/ui/status";

export interface LockMark { state: Status; title: string; icon?: string }

const MARKS: Record<VergenceLock, LockMark> = {
  "locked": { state: "ok", title: "Vergence locked on the target" },
  "hunting": { state: "warning", title: "Vergence hunts: it steps back and forth without settling" },
  "ambiguous": { state: "warning", icon: "two-peaks", title: "Two places match equally well and are about as near: the loop holds" },
  "low-score": { state: "warning", title: "The match is too weak to step on" },
  "stale": { state: "warning", title: "The match is too old to step on" },
  "not-following": { state: "warning", title: "The mirrors do not follow: the loop does not step" },
  "held": { state: "idle", title: "Vergence held by the operator, a drag, a timeout or Autotune" },
};

/** Beside the lock's glyph while the target repeats; `ambiguous` says it already. */
export const repeatingMark = (lock: VergenceLock | null, repeating: boolean): LockMark | null =>
  repeating && lock && lock !== "ambiguous" ? { state: "idle", icon: "two-peaks", title: "The target repeats: each eye keeps to the nearest place" } : null;

/** The glyph of `telemetry.vergence_lock`; null while the loop has no verdict. */
export const lockMark = (lock: VergenceLock | null): LockMark | null => lock && MARKS[lock];
