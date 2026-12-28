// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Manual-control "split fovea" rule — pure: the
// tiny per-eye override precedence rule (override > unified), unit-testable
// without a live session. Behavior spec: docs/spec/application/manual-control.md §split.

import type { Eye, Target } from "core/Motion";
import type { Pos } from "@lib/eyes";
import { withinRange } from "@lib/mirror-refusal";
import type { PlannedMap } from "@lib/motion-calibration";
import type { SplitVolts } from "./contract";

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

/** What of its target an eye at the edge of its range misses, rad; null: it reaches it. */
export type Shortfall = { L: number | null; R: number | null };

/** Holds each eye whose target lies past its edge at the nearest point of it, in volts as its pad does,
 *  and says how far short of the target that is. */
export function withinReach(
  angles: { l: Pos; r: Pos },
  split: SplitVolts,
  planned: { L: PlannedMap; R: PlannedMap },
  edgeVolts: { L?: number; R?: number },
): { held: SplitVolts; short: Shortfall } {
  const held = { ...split }, short: Shortfall = { L: null, R: null };
  for (const [side, eye] of [["l", "L"], ["r", "R"]] as const) {
    const volts = split[side] ?? planned[eye].volts(angles[side]);
    const edge = withinRange(volts, edgeVolts[eye]);
    if (edge.x === volts.x && edge.y === volts.y) continue;
    const asked = split[side] ? planned[eye].angle(volts) : angles[side], at = planned[eye].angle(edge);
    held[side] = edge;
    short[eye] = Math.hypot(asked.x - at.x, asked.y - at.y);
  }
  return { held, short };
}

/** The shortfall in degrees; undefined for none, or less than it can show. */
export function shortText(rad: number | null): string | undefined {
  if (rad === null) return undefined;
  const degrees = rad * 180 / Math.PI;
  return degrees < 0.01 ? undefined : `${degrees.toFixed(degrees < 1 ? 2 : 1)}°`;
}
