// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Manual-control "split fovea" state — pure, session-local, NOT persisted: the
// tiny per-eye override precedence rule (override > unified), unit-testable
// without a live session. Behavior spec: docs/spec/application/manual-control.md §split.

import type { Eye, Target } from "core/Motion";
import type { Pos } from "@lib/eyes";

/** Per-eye volt override. `null` = that eye follows the unified target. */
export type SplitVolts = { l: Pos | null; r: Pos | null };

/** Fresh unified state — both eyes on the shared solution. */
export function unifiedSplit(): SplitVolts {
  return { l: null, r: null };
}

/** The follow commands for per-eye target angles: an eye's volt override WINS
 *  over its angle (override > unified); unified eyes move as one pair. */
export function eyeTargets(
  angles: { l: Pos; r: Pos },
  split: SplitVolts,
): { eye: Eye; target: Target }[] {
  if (!split.l && !split.r) return [{ eye: "both", target: { angles: [angles.l, angles.r] } }];
  return [
    { eye: "L", target: split.l ? { volts: split.l } : { angles: angles.l } },
    { eye: "R", target: split.r ? { volts: split.r } : { angles: angles.r } },
  ];
}

/** Booleans the UI reads to mark which eyes are steered independently. */
export function splitFlags(split: SplitVolts): { l: boolean; r: boolean } {
  return { l: split.l !== null, r: split.r !== null };
}
