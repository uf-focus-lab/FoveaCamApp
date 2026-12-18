// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Controller status wording shared by the title bar, the profiler and Settings.

import type {
  ControllerCalibrationState,
  ControllerDisarm,
  ControllerGrant,
} from "@lib/orchestrator/contracts";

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
