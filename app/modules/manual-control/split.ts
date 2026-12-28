// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Manual-control "split fovea" rule — pure: the
// tiny per-eye override precedence rule (override > unified), unit-testable
// without a live session. Behavior spec: docs/spec/application/manual-control.md §split.

import type { Eye as EyeOrBoth, Target } from "core/Motion";
import type { Eye, Pos } from "@lib/eyes";
import type { Asked } from "@lib/mirror-refusal";
import type { SplitVolts } from "./contract";

/** Fresh unified state — both eyes on the shared solution. */
export function unifiedSplit(): SplitVolts {
  return { l: null, r: null };
}

/** What each eye is asked for: its volt override WINS over its angle (override > unified). */
export const askedOf = (angles: { l: Pos; r: Pos }, split: SplitVolts): Record<Eye, Asked> => ({
  L: split.l ? { volts: split.l } : { angles: angles.l },
  R: split.r ? { volts: split.r } : { angles: angles.r },
});

/** The follow commands for that; unified eyes move as one pair. */
export function eyeTargets(
  angles: { l: Pos; r: Pos },
  split: SplitVolts,
): { eye: EyeOrBoth; target: Target }[] {
  if (!split.l && !split.r) return [{ eye: "both", target: { angles: [angles.l, angles.r] } }];
  const { L, R } = askedOf(angles, split);
  return [{ eye: "L", target: L }, { eye: "R", target: R }];
}

/** Booleans the UI reads to mark which eyes are steered independently. */
export function splitFlags(split: SplitVolts): { l: boolean; r: boolean } {
  return { l: split.l !== null, r: split.r !== null };
}
