// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { refusedTitle } from "@src/components/controller-status";
import { STARVED, type TargetRefusal } from "./planner/refusal";

/** Tooltip of a target's fault: a planner refusal, or a scan that keeps
 *  missing its code boundary. */
export function targetFaultTitle(fault: TargetRefusal): string {
  return fault.fault === STARVED.fault ? "Skipped every round · lands past its code boundary" : refusedTitle(fault.fault);
}
