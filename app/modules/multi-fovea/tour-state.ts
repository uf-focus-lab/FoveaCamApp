// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { RollingTelemetry } from "./contract";
import { tourFaultTitle } from "./fault-title";
import { FAULT_REASON } from "@lib/motion-status";
import { awaitsStart, TOUR_STOPPED, TOUR_WAITING } from "./planner/refusal";

export type TourButton = { icon: "play" | "stop"; running?: boolean; pending?: boolean; title: string; action?: "play" | "stop" };
export type TourMark = { state: "fault" | "warning" | "decide"; title: string; /** Instead of the state's own. */ icon?: string };

export type TourInputs = {
  rolling: Pick<RollingTelemetry, "phase" | "available" | "error" | "fault" | "faultDetail">;
  ready: boolean;
  /** An edit or start the session refused. */
  refused: string;
  /** The operator stopped the tour. */
  held: boolean;
  cameraFaults: string[];
  stalls: string[];
};

/** Start/Stop says what a press does; what is wrong is a mark of its own beside it. */
export function tourState({ rolling, ready, refused, held, cameraFaults, stalls }: TourInputs): { button: TourButton; mark?: TourMark } {
  const { phase, available, error, fault, faultDetail } = rolling;
  const reason = refused || error;
  const mark = (state: TourMark["state"], ...lines: (string | null | undefined | false)[]): TourMark | undefined => {
    const title = lines.filter(Boolean).join(" · ");
    return title ? { state, title } : undefined;
  };
  if (!ready && !reason && phase !== "fault")
    return { button: { icon: "play", pending: true, title: "Starting" }, mark: mark("fault", ...cameraFaults) };
  if (!ready || !available || phase === "fault")
    return { button: { icon: "play", title: "Tour unavailable" }, mark: mark("fault", ...cameraFaults, reason || "Tour unavailable") };
  if (phase === "stopping")
    return { button: { icon: "stop", pending: true, title: "Stopping" }, mark: mark("fault", ...cameraFaults) };
  if (phase === "idle")
    return { button: { icon: "play", title: "Start tour", action: "play" },
      mark: mark("fault", ...cameraFaults) ?? (fault && awaitsStart(fault) ? mark(fault === TOUR_WAITING ? "decide" : "fault", tourFaultTitle(fault, faultDetail)) : held ? undefined : mark(refused ? "fault" : "warning", reason)) };
  const failed = cameraFaults.length || fault;
  return {
    button: { icon: "stop", running: true, title: phase === "starting" ? "Starting · Stop tour" : "Stop tour", action: "stop" },
    mark: !failed && stalls.length ? { state: "warning", icon: "hourglass", title: stalls.join(" · ") } : mark(cameraFaults.length || fault === TOUR_STOPPED || fault && fault in FAULT_REASON ? "fault" : "warning",
      ...cameraFaults, ...stalls, fault && tourFaultTitle(fault, faultDetail)),
  };
}

/** The name of a halt, as beside a picture; other marks keep to their tooltip. */
export const markText = (mark: TourMark | undefined, { fault, faultDetail }: Pick<RollingTelemetry, "fault" | "faultDetail">): string =>
  !fault || !awaitsStart(fault) || mark?.title !== tourFaultTitle(fault, faultDetail) ? "" : fault === TOUR_WAITING ? "waiting" : "halted";
