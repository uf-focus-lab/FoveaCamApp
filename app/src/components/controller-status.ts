// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Controller status wording and glyph states shared by every window.

import type {
  ControllerBinding,
  ControllerCalibrationState,
  ControllerDisarm,
  ControllerGrant,
  ControllerStoreInfo,
  StoredRecordInfo,
} from "@lib/orchestrator/contracts";
import type { Status } from "../ui/status";

export const GRANT_REASON: Record<ControllerGrant["grant"], string> = {
  granted: "granted",
  notRequested: "lifted not requested",
  noMirrorRecord: "no valid mirror record for both mirrors",
  noBind: "cameras not bound in this connection",
  bindMismatch: "a camera does not match the binding",
  storeIgnored: "store ignored after repeated watchdog resets",
  unsupported: "lifted profile unsupported by the firmware",
  mirrorModel: "mirror model rejected by the guard",
  unknown: "unknown",
};

export const DISARM_REASON: Record<ControllerDisarm, string> = {
  none: "",
  host: "disabled by the host",
  lease: "host requests stopped (lease expired)",
  crash: "firmware crash",
  watchdog: "watchdog reset",
  fault: "motion fault",
  unknown: "unknown cause",
};

export function grantTitle({ profile, grant }: ControllerGrant): string {
  if (profile === "lifted") return "Lifted profile";
  if (profile === "baseline") return `Baseline profile, 120 Hz filter · ${GRANT_REASON[grant]}`;
  return "Profile unknown";
}

const ROLE_NAME = { L: "left camera", R: "right camera", C: "center camera", rig: "rig" } as const;

/** lifted: the lifted profile is granted; refused: baseline after a refused
 *  lift; idle: baseline not requested, or the profile is unknown. */
export type ProfileMarkState = "lifted" | "refused" | "idle";

export function profileMark(grant: ControllerGrant | null): ProfileMarkState {
  if (!grant) return "idle";
  if (grant.profile === "lifted") return "lifted";
  if (grant.profile === "baseline" && grant.grant !== "notRequested" && grant.grant !== "granted") return "refused";
  return "idle";
}

export function profileMarkTitle(grant: ControllerGrant | null): string {
  return grant ? grantTitle(grant) : "Profile unknown · controller disconnected";
}

export function pendingTitle(pending: number): string {
  return `${pending} ${pending === 1 ? "record waits" : "records wait"} for the mirror drivers to disable before writing`;
}

export function calibrationTitle({ state, role, reason }: ControllerCalibrationState, pending = 0): string {
  const head = {
    unknown: "Controller calibration unknown",
    valid: "Controller calibration valid",
    reassigned: "Controller calibration valid, reassigned camera",
    invalid: "Controller calibration invalid",
  }[state];
  const detail = [role ? ROLE_NAME[role] : null, reason].filter(Boolean).join(": ");
  return [head, detail, pending ? pendingTitle(pending) : ""].filter(Boolean).join(" · ");
}

const CALIBRATION_STATUS: Record<ControllerCalibrationState["state"], Status> = {
  unknown: "idle",
  valid: "ok",
  reassigned: "warning",
  invalid: "fault",
};

type CalibrationSource = {
  connected: boolean;
  calibration: ControllerCalibrationState;
  store: ControllerStoreInfo | null;
};

/** The calibration validity glyph; idle while the controller is disconnected. */
export function calibrationStatus({ connected, calibration, store }: CalibrationSource): { state: Status; title: string } {
  if (!connected) return { state: "idle", title: "Controller calibration unknown · controller disconnected" };
  return { state: CALIBRATION_STATUS[calibration.state], title: calibrationTitle(calibration, store?.pending ?? 0) };
}

type BindResult = ControllerBinding["roles"][number]["result"];

export function bindStatus(result: BindResult): { state: Status; title: string } {
  switch (result) {
    case "match": return { state: "ok", title: "Serial matches binding" };
    case "mismatch": return { state: "fault", title: "Serial differs from binding" };
    case "absent": return { state: "warning", title: "Camera absent" };
    case "unknown": return { state: "idle", title: "Binding unknown" };
    default: return { state: "idle", title: "Not bound yet" };
  }
}

const RECORD_STATUS: Record<StoredRecordInfo["status"], { state: Status; text: string }> = {
  ok: { state: "ok", text: "Record valid" },
  badCrc: { state: "fault", text: "CRC mismatch" },
  badLength: { state: "fault", text: "Length mismatch" },
  unknownSchema: { state: "warning", text: "Unknown schema" },
  unknown: { state: "idle", text: "Status unknown" },
};

export function recordStatus({ status, schema }: Pick<StoredRecordInfo, "status" | "schema">): { state: Status; title: string } {
  const { state, text } = RECORD_STATUS[status];
  return { state, title: `${text} · schema ${schema}` };
}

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

export function faultReason(fault: string): string {
  return (FAULT_REASON as Record<string, string | undefined>)[fault] ?? fault;
}

/** Tooltip of a refused control or run state; `detail` is the planner's own message. */
export function refusedTitle(fault: string, detail?: string | null): string {
  return `Refused · ${detail || faultReason(fault)}`;
}

/** Tooltip of a motion fault by name: a planner refusal, else the fault kind. */
export function motionFaultTitle(name: string): string {
  return name in FAULT_REASON ? refusedTitle(name) : `Motion fault · ${name}`;
}

/** Tooltip of a refused mirror target; undefined while accepted. */
export function refusalTitle(refusal: { fault: string; detail: string | null } | null): string | undefined {
  return refusal ? refusedTitle(refusal.fault, refusal.detail) : undefined;
}
