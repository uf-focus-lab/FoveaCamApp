// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Status } from "@src/ui/status";

export interface LockMark { state: Status; title: string; icon?: string }

const MARKS: Record<string, LockMark> = {
  "locked": { state: "ok", title: "Vergence locked on the target" },
  "hunting": { state: "warning", title: "Vergence hunts: it steps back and forth without settling" },
  "ambiguous": { state: "warning", icon: "two-peaks", title: "Two disparities match about equally well: the loop holds" },
  "low-score": { state: "warning", title: "The match is too weak to step on" },
  "stale": { state: "warning", title: "The match is too old to step on" },
  "not-following": { state: "warning", title: "The mirrors do not follow: the loop does not step" },
  "held": { state: "idle", title: "Vergence held by the operator, a drag, a timeout or Autotune" },
};

/** The glyph of `telemetry.vergence_lock`: a key of `MARKS`, or null while the loop has no verdict.
 *  Null also for a session that does not send it, or sends a word this page does not know. */
export const lockMark = (value: unknown): LockMark | null =>
  typeof value === "string" && Object.hasOwn(MARKS, value) ? MARKS[value]! : null;
