// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The glyphs beside a vergence status.
import type { VergenceLock } from "@lib/vergence/lock";
import type { Status } from "@src/ui/status";

export interface LockMark { state: Status; title: string; icon?: string }

const MARKS: Record<VergenceLock, LockMark> = {
  "locked": { state: "ok", title: "Vergence locked on the target" },
  "hunting": { state: "warning", title: "Vergence hunts: it steps without settling, or confirms the place it found" },
  "ambiguous": { state: "warning", icon: "two-peaks", title: "Two places match equally well and are about as near: the loop holds" },
  "low-score": { state: "warning", title: "No clear match to step on: too weak, as good right beside, or without a partner in the other eye" },
  "stale": { state: "warning", title: "The match is too old to step on" },
  "not-following": { state: "warning", title: "The mirrors do not follow: the loop does not step" },
  "held": { state: "idle", title: "Vergence held by the operator, a drag or a timeout" },
};

/** While the target repeats, beside any verdict but `ambiguous`, which says it already. */
export const REPEATING = { state: "idle", icon: "two-peaks", title: "The target repeats: this may be the wrong repeat" } as const satisfies LockMark;
export const repeatingMark = (lock: VergenceLock | null, repeating: boolean): LockMark | null =>
  repeating && lock && lock !== "ambiguous" ? REPEATING : null;

/** The glyph of `telemetry.vergence_lock`; null while the loop has no verdict. */
export const lockMark = (lock: VergenceLock | null): LockMark | null => lock && MARKS[lock];
