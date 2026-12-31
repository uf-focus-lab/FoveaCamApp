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
import { refusedTitle } from "@lib/motion-status";

export const GRANT_REASON: Record<ControllerGrant["grant"], string> = {
  granted: "granted",
  notRequested: "no app asked for Lifted",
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

export const PROFILE_NAME: Record<ControllerGrant["profile"], string> = { lifted: "Lifted", baseline: "Baseline", unknown: "Unknown" };

export const BASELINE_FILTER = "120 Hz";

export function grantTitle({ profile, grant }: ControllerGrant): string {
  if (profile === "lifted") return "Lifted profile";
  if (profile === "baseline") return `Baseline profile, ${BASELINE_FILTER} filter · ${GRANT_REASON[grant]}`;
  return "Profile unknown";
}

/** The profile is chosen when the output is switched on; who asked for another later did not get it. */
export function missedTitle(asked: "baseline" | "lifted", { profile }: ControllerGrant): string {
  return `Profile: asked ${asked}, running ${profile}`;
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

/** The calibration validity glyph; idle while the controller is disconnected or its orchestrator stopped. */
export function calibrationStatus({ connected, calibration, store }: CalibrationSource, orchestratorStopped = false): { state: Status; title: string } {
  if (orchestratorStopped) return { state: "idle", title: "Controller calibration unknown · orchestrator stopped" };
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

/** Tooltip of a refused mirror target; undefined while accepted. */
export function refusalTitle(refusal: { fault: string; detail: string | null } | null): string | undefined {
  return refusal ? refusedTitle(refusal.fault, refusal.detail) : undefined;
}
