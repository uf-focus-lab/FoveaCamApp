// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { refusedTitle } from "@src/components/controller-status";
import { STARVED, TOUR_STOPPED, type TargetRefusal } from "./planner/refusal";

/** Tooltip of a target's fault: a planner refusal, or a scan that keeps
 *  missing its code boundary. */
export function targetFaultTitle(fault: TargetRefusal): string {
  if (fault.fault === STARVED.fault) return "Skipped every round · lands past its code boundary";
  const title = refusedTitle(fault.fault);
  return fault.needsLifted ? title + " · tracked scans need the lifted profile" : title;
}

/** Tooltip of a fault not tied to one target. */
export function tourFaultTitle(fault: string): string {
  return fault === TOUR_STOPPED ? "Tour stopped · planning outlasts its lead · stop, then start"
    : targetFaultTitle({ fault, keys: [] });
}
