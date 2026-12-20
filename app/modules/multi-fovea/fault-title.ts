// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { motionFaultTitle, refusedTitle } from "@src/components/controller-status";
import { STARVED, TOUR_STOPPED, type TargetRefusal } from "./planner/refusal";

/** Tooltip of a target's fault: a planner refusal, or a scan that keeps
 *  missing its code boundary. */
export function targetFaultTitle(fault: TargetRefusal): string {
  if (fault.fault === STARVED.fault) return "Skipped every round · lands past its code boundary";
  return [refusedTitle(fault.fault), fault.flyingPrevious ? "flying the last applied" : "not in the tour",
    fault.needsLifted && "tracked scans need the lifted profile"].filter(Boolean).join(" · ");
}

const STREAM_FAULT: Record<string, string> = {
  underrun: "Underrun · the mirror ran out of planned path",
  lateSplice: "Late splice · a replacement landed after its start",
  lateTick: "Late tick · the controller loop ran late",
  txDropped: "Dropped packet · the controller lost a command",
  hostStale: "Host stale · the planner loop stalled",
};

/** Tooltip of a fault not tied to one target: a planner refusal, or a
 *  stream fault by kind. */
export function tourFaultTitle(fault: string): string {
  if (fault === TOUR_STOPPED) return "Tour stopped · planning can't keep up · Stop, then Start";
  return STREAM_FAULT[fault] ?? motionFaultTitle(fault);
}
