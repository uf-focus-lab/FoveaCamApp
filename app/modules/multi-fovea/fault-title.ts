// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { motionFaultTitle, refusedTitle, WAITING } from "@lib/motion-status";
import { STARVED, TOUR_HALTED, TOUR_LINK_LOST, TOUR_STALLED, TOUR_STOPPED, TOUR_WAITING, type TargetRefusal } from "./planner/refusal";

/** Tooltip of a target's fault: a planner refusal, or a scan that keeps
 *  missing its code boundary. */
export function targetFaultTitle(fault: TargetRefusal): string {
  if (fault.fault === STARVED.fault) return "Skipped every round · lands past its code boundary";
  return [refusedTitle(fault.fault), fault.flyingPrevious ? "flying the last applied" : "not in the tour"].join(" · ");
}

/** Tooltip of a fault not tied to one target: a planner refusal, or a
 *  stream fault by kind, with the producer's detail. */
export function tourFaultTitle(fault: string, detail?: string | null): string {
  if (fault === TOUR_STOPPED) return "Tour stopped · planning can't keep up · Stop, then Start";
  if (fault === TOUR_HALTED) return "The mirror output went off · switch it on, then Start tour";
  if (fault === TOUR_WAITING || fault === TOUR_STALLED) return `${detail ?? WAITING} · Start tour`;
  if (fault === TOUR_LINK_LOST) return "The controller disconnected · connect it, then Start tour";
  return [motionFaultTitle(fault), detail].filter(Boolean).join(" · ");
}
