// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { deepEqual } from "@lib/store-patch";
import type { TargetDefinition } from "./targets";

/** The target controls a planner refusal can name. */
export type RefusalKey =
  | "aim" | "aimOffset" | "exposureUs"
  | "scan_hz" | "scan_amp" | "scan_ratio" | "scan_axis_deg" | "scan_phase" | "scan_window";

/** `flyingPrevious`: the target's last applied version keeps flying;
 *  `needsLifted`: refused on the baseline profile, the lifted one draws it. */
export type TargetRefusal = { fault: string; keys: RefusalKey[]; flyingPrevious?: true; needsLifted?: true };

/** A target whose visits keep missing their code-boundary deadline. */
export const STARVED: TargetRefusal = { fault: "Starved", keys: ["scan_phase", "scan_hz"] };

/** The planner stopped a tour it cannot plan within its lead. */
export const TOUR_STOPPED = "lead";

const PROFILE_LIMITED = new Set(["Shape", "Slew", "Accel"]);

/** A tracked scan the baseline mirror limits refuse. */
export function needsLifted(target: TargetDefinition, fault: string): boolean {
  return target.location.kind === "track" && target.program.kind !== "object" && PROFILE_LIMITED.has(fault);
}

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
  if (!scan) return ["exposureUs"];
  if (fault === "Shape") return [...SCAN_KEYS];
  return ["scan_hz", "scan_amp"];
}
