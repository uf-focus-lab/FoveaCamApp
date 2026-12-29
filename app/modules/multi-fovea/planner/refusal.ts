// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { deepEqual } from "@lib/store-patch";
import type { TargetDefinition } from "./targets";

/** The target controls a planner refusal can name. */
export type RefusalKey =
  | "aim" | "aimOffset" | "exposureUs"
  | "scan_hz" | "scan_amp" | "scan_ratio" | "scan_axis_deg" | "scan_phase" | "scan_window";

/** `flyingPrevious`: the target's last applied version keeps flying. */
export type TargetRefusal = { fault: string; keys: RefusalKey[]; flyingPrevious?: true };

/** A target whose visits keep missing their code-boundary deadline. */
export const STARVED: TargetRefusal = { fault: "Starved", keys: ["scan_phase", "scan_hz"] };

/** The planner stopped a tour it cannot plan within its lead. */
export const TOUR_STOPPED = "lead";
/** The mirror output is off, and no tour flies. */
export const TOUR_HALTED = "halted";
/** The controller is gone, and no tour flies. */
export const TOUR_LINK_LOST = "noController";
/** The mirrors can move again: only Start flies a tour, an edit does not. */
export const TOUR_WAITING = "waiting";
/** The same after a stop of the planner's own; the detail says which. */
export const TOUR_STALLED = "stalled";
export const awaitsStart = (fault: string | null) => fault === TOUR_STALLED || fault === TOUR_HALTED || fault === TOUR_LINK_LOST || fault === TOUR_WAITING;

const SCAN_KEYS = ["scan_hz", "scan_amp", "scan_ratio", "scan_axis_deg", "scan_phase", "scan_window"] as const;

function editedKeys(next: TargetDefinition, accepted: TargetDefinition): RefusalKey[] {
  const keys: RefusalKey[] = [];
  const [a, b] = [next.location, accepted.location];
  if (a.kind === "fixed" && b.kind === "fixed" && !deepEqual(a.angle, b.angle)) keys.push("aim");
  if (a.kind === "track" && b.kind === "track" && !deepEqual(a.aimOffset, b.aimOffset)) keys.push("aimOffset");
  const [p, q] = [next.program, accepted.program];
  if (p.kind === "object" && q.kind === "object" && p.exposureUs !== q.exposureUs) keys.push("exposureUs");
  if (p.kind !== "object" && q.kind !== "object")
    keys.push(...SCAN_KEYS.filter(key => !deepEqual(p.profile[key], q.profile[key])));
  return keys;
}

/** The controls a refusal belongs to: those edited since the accepted
 *  version of the target, else the ones the fault kind names. */
export function refusedKeys(next: TargetDefinition, accepted: TargetDefinition | undefined, fault: string): RefusalKey[] {
  const edited = accepted ? editedKeys(next, accepted) : [];
  if (edited.length) return edited;
  const scan = next.program.kind !== "object";
  if (fault === "Range") return [next.location.kind === "fixed" ? "aim" : "aimOffset", ...(scan ? ["scan_amp" as const] : [])];
  return scan ? [...SCAN_KEYS] : ["exposureUs"];
}
