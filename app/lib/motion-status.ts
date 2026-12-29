// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Why motion is not doing what was asked: one typed status, one text table.
// Sessions name a kind; every window renders it with `statusView`.
// Status text: `[eye ]name`, lower case except the planner's fault names; a
// window puts it after its own state as `state — text`. Title: `Head · reason`.

import type { Eye } from "./eyes.js";

export type MotionStatusKind =
  | "noCameras" | "noController" | "uncalibrated" | "cameraRate" | "readout" | "exposure"
  | "noFrame" | "cancelled" | "refused" | "output" | "halted" | "waiting" | "stream" | "stopped" | "failed";

/** `fault` is the planner's fault name of a refusal or the kind of a stream
 *  fault, or of the planner's own stop that `waiting` follows; `detail` is the producer's own message, shown in the tooltip. */
export type MotionStatus = {
  kind: MotionStatusKind;
  eye?: Eye | null;
  fault?: string;
  detail?: string | null;
};

/** Why a command that moves the mirrors is refused while their output is off. */
export const OUTPUT_OFF = "The mirror output is switched off.";
/** Why the output is off while its switch is on. */
export const LINK_LOST = "The controller disconnected";
export const linkLost = (status: StatusView) => status.title.includes(LINK_LOST);
/** The output is on again, and no command came yet. */
export const WAITING = "Waiting since the output went off";
/** The controller is back, and no command came yet. */
export const WAITING_LINK = "Waiting since the controller disconnected";

/** The planner stopped the mirrors by itself with `fault`, and no command came yet. */
export const stoppedTitle = (fault: string) =>
  `Stopped: ${fault === "hostStale" ? "the app stalled" : STREAM_FAULT[fault]?.text ?? fault}`;

export type StatusView = {
  /** `decide`: it waits for the operator, and nothing failed. */
  state: "decide" | "warning" | "fault";
  kind: MotionStatusKind;
  eye: Eye | null;
  /** The planner's fault name of a refusal. */
  fault?: string;
  text: string;
  title: string;
};

/** Planner faults: the `code` of a refused command (a path out of range or a
 *  malformed shape), the `detail` of a plan fault. */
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

/** Stream faults by kind: the status-line name and what happened. */
export const STREAM_FAULT: Record<string, { text: string; reason: string }> = {
  underrun: { text: "underrun", reason: "the mirror ran out of planned path" },
  lateSplice: { text: "late splice", reason: "a replacement reached the reader after its start" },
  lateTick: { text: "late tick", reason: "the controller loop ran late" },
  guardClamped: { text: "guard clamped", reason: "the controller clamped the mirror command into its safe envelope" },
  storeRecord: { text: "store record", reason: "a stored mirror record was skipped" },
  txDropped: { text: "dropped packet", reason: "the controller dropped packets" },
  logDropped: { text: "dropped log", reason: "the controller dropped log lines over its rate limit" },
  frameTimeout: { text: "cut request", reason: "a request reached the controller only in part" },
  usbCount: { text: "USB count", reason: "the controller's USB driver lost count of its bytes" },
  hostStale: { text: "host stale", reason: "the app stopped answering the planner" },
  clockSettling: { text: "clock settling", reason: "the controller answers too slowly to time a trigger" },
  trackAhead: { text: "camera clock", reason: "a camera stamps its frames ahead of the host clock, so the mirror holds; reopen the app" },
  trackNotFinite: { text: "broken track", reason: "a tracker gave a target that is no number, so the mirror holds" },
  windowsMissed: { text: "windows missed", reason: "exposures opened before the planner queued them" },
  plannerSilent: { text: "planner silent", reason: "the mirrors braked with no service from the planner" },
  lead: { text: "lead", reason: "planning outlasts the lead and reserve" },
  refused: { text: "controller refused", reason: "the controller refused a program write" },
  triggers: { text: "triggers", reason: "the controller refused trigger chunks or they already fired" },
  halt: { text: "halt", reason: "the controller refused the halt" },
  disarm: { text: "disarm", reason: "the controller disarmed itself" },
  closed: { text: "closed", reason: "the motion stream closed" },
  plan: { text: "plan", reason: "the planner refused the program" },
};

export function faultReason(fault: string): string {
  return (FAULT_REASON as Record<string, string | undefined>)[fault] ?? fault;
}

/** Tooltip of a refused control or run state; `detail` is the planner's own message. */
export function refusedTitle(fault: string, detail?: string | null): string {
  const reason = detail || faultReason(fault);
  return reason === fault ? `Refused · ${fault}` : `Refused · ${fault} · ${reason}`;
}

const capitalize = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** Tooltip of a motion fault by name: a planner refusal, a stream fault, else the fault kind. */
export function motionFaultTitle(name: string): string {
  if (name in FAULT_REASON) return refusedTitle(name);
  const stream = STREAM_FAULT[name];
  return stream ? `${capitalize(stream.text)} · ${stream.reason}` : `Motion fault · ${name}`;
}

const TEXT: Record<MotionStatusKind, string> = {
  noCameras: "no cameras",
  noController: "no controller",
  uncalibrated: "uncalibrated",
  cameraRate: "camera rate",
  readout: "readout",
  exposure: "exposure",
  noFrame: "no frame",
  cancelled: "cancelled",
  refused: "refused",
  output: "output refused",
  halted: "halted",
  waiting: "waiting",
  stream: "motion fault",
  stopped: "stopped",
  failed: "failed",
};

const TITLE: Record<MotionStatusKind, string> = {
  noCameras: "No camera triple leased",
  noController: "No controller connected",
  uncalibrated: "Calibration not loaded",
  cameraRate: "Camera frame rate below the scan rate",
  readout: "Camera readout does not fit the exposure windows",
  exposure: "Camera exposure refused",
  noFrame: "No frame yet",
  cancelled: "Cancelled",
  refused: "Refused",
  output: "Mirror output refused",
  halted: "Mirror output is off",
  waiting: WAITING,
  stream: "Motion fault",
  stopped: "Stopped",
  failed: "Failed",
};

/** What an eye's own view shows of a status: not what names the other eye. */
export const statusOver = (status: StatusView | null, eye: Eye): StatusView | null =>
  status && (status.eye ?? eye) === eye ? status : null;

export function statusView(status: MotionStatus): StatusView {
  const { kind, eye, fault, detail } = status;
  const named = kind === "refused" && fault ? fault
    : kind === "stream" && fault ? STREAM_FAULT[fault]?.text ?? fault
    : kind === "waiting" && fault ? TEXT.halted
    : TEXT[kind];
  const head = kind === "refused" && fault ? refusedTitle(fault)
    : kind === "stream" && fault ? motionFaultTitle(fault)
    : kind === "waiting" && fault ? stoppedTitle(fault)
    : kind === "waiting" && detail ? detail
    : TITLE[kind];
  return {
    state: kind === "output" || kind === "halted" || kind === "refused" || kind === "failed" ? "fault" : kind === "waiting" ? fault ? "fault" : "decide" : "warning",
    kind,
    eye: eye ?? null,
    fault: kind === "refused" ? fault : undefined,
    text: eye ? `${eye} ${named}` : named,
    title: [eye && `${eye} eye`, head, !head.includes(detail ?? "") && detail].filter(Boolean).join(" · "),
  };
}

/** Shown as a halt: the output is off, or the planner stopped the mirrors by itself. A command is refused only for the first. */
export const isHalt = (view: StatusView | null | undefined): boolean =>
  view?.kind === "halted" || view?.kind === "waiting" && view.state === "fault";

/** An error that names its status; `statusOf` reads it back. */
export class MotionStatusError extends Error {
  constructor(readonly status: MotionStatus) {
    super(statusView(status).title);
  }
}

/** A thrown error as a status: a named one, a planner refusal (`code`, `lane`), else failed. */
export function statusOf(error: unknown): MotionStatus {
  if (error instanceof MotionStatusError) return error.status;
  const { code, lane } = (error ?? {}) as { code?: unknown; lane?: unknown };
  const detail = error instanceof Error ? error.message : String(error);
  const eye = lane === "L" || lane === "R" ? lane : null;
  return typeof code === "string" ? { kind: "refused", eye, fault: code, detail } : { kind: "failed", detail };
}
