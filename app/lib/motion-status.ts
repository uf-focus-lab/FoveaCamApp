// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Why motion is not doing what was asked: one typed status, one text table.
// Sessions name a kind; every window renders it with `statusView`.

export type Eye = "L" | "R";

export type MotionStatusKind =
  | "noCameras" | "noController" | "uncalibrated" | "cameraRate" | "readout" | "exposure"
  | "pipes" | "cancelled" | "lost" | "refused" | "output" | "stream" | "stopped" | "failed";

/** `fault` is the planner's fault name of a refusal or the kind of a stream
 *  fault; `detail` is the producer's own message, shown in the tooltip. */
export type MotionStatus = {
  kind: MotionStatusKind;
  eye?: Eye | null;
  fault?: string;
  detail?: string | null;
};

export type StatusView = {
  state: "warning" | "fault";
  kind: MotionStatusKind;
  eye: Eye | null;
  text: string;
  title: string;
};

/** Planner refusals: the `code` of a refused command, the `detail` of a plan fault. */
export type PlannerFaultName = "Range" | "Slew" | "Accel" | "Shape" | "Join" | "Duration" | "Accuracy" | "Late";

export const FAULT_REASON: Record<PlannerFaultName, string> = {
  Range: "beyond the mirror range",
  Slew: "faster than the mirror slew limit",
  Accel: "beyond the mirror acceleration limit",
  Shape: "no drawable shape",
  Join: "velocity step where the path joins",
  Duration: "segment duration out of bounds",
  Accuracy: "path cannot be fitted within tolerance",
  Late: "planned too late to splice",
};

export const STREAM_FAULT: Record<string, string> = {
  underrun: "Underrun · the mirror ran out of planned path",
  lateSplice: "Late splice · a replacement landed after its start",
  lateTick: "Late tick · the controller loop ran late",
  txDropped: "Dropped packet · the controller lost a command",
  hostStale: "Host stale · the planner loop stalled",
};

export function faultReason(fault: string): string {
  return (FAULT_REASON as Record<string, string | undefined>)[fault] ?? fault;
}

/** Tooltip of a refused control or run state; `detail` is the planner's own message. */
export function refusedTitle(fault: string, detail?: string | null): string {
  return `Refused · ${detail || faultReason(fault)}`;
}

/** Tooltip of a motion fault by name: a planner refusal, a stream fault, else the fault kind. */
export function motionFaultTitle(name: string): string {
  if (name in FAULT_REASON) return refusedTitle(name);
  return STREAM_FAULT[name] ?? `Motion fault · ${name}`;
}

const TEXT: Record<MotionStatusKind, string> = {
  noCameras: "no cameras",
  noController: "no controller",
  uncalibrated: "uncalibrated",
  cameraRate: "camera rate",
  readout: "readout",
  exposure: "exposure",
  pipes: "pipes",
  cancelled: "cancelled",
  lost: "lost",
  refused: "refused",
  output: "mirror output",
  stream: "motion fault",
  stopped: "stopped",
  failed: "failed",
};

const TITLE: Record<MotionStatusKind, string> = {
  noCameras: "No camera triple leased",
  noController: "No controller connected",
  uncalibrated: "Mirror calibration not loaded",
  cameraRate: "Camera frame rate below the scan rate",
  readout: "Camera readout does not fit the exposure windows",
  exposure: "Camera exposure refused",
  pipes: "Pipes unavailable",
  cancelled: "Cancelled",
  lost: "Target lost",
  refused: "Refused",
  output: "Mirror output refused",
  stream: "Motion fault",
  stopped: "Stopped",
  failed: "Failed",
};

export function statusView(status: MotionStatus): StatusView {
  const { kind, eye, fault, detail } = status;
  const named = kind === "refused" || kind === "stream" ? fault ?? TEXT[kind] : TEXT[kind];
  const head = kind === "refused" && fault ? refusedTitle(fault)
    : kind === "stream" && fault ? motionFaultTitle(fault)
    : TITLE[kind];
  return {
    state: kind === "output" || kind === "failed" ? "fault" : "warning",
    kind,
    eye: eye ?? null,
    text: eye ? `${eye} ${named}` : named,
    title: [eye && `${eye} eye`, head, detail].filter(Boolean).join(" · "),
  };
}

/** An error that names its status; `statusOf` reads it back. */
export class MotionStatusError extends Error {
  constructor(readonly status: MotionStatus) {
    super(statusView(status).title);
  }
}

/** A thrown error as a status: a named one, a planner refusal (`code`), else failed. */
export function statusOf(error: unknown): MotionStatus {
  if (error instanceof MotionStatusError) return error.status;
  const code = (error as { code?: unknown } | null)?.code;
  const detail = error instanceof Error ? error.message : String(error);
  return typeof code === "string" ? { kind: "refused", fault: code, detail } : { kind: "failed", detail };
}
