// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The rig might still be armed: what MAIN tells every window until a sweep confirms it.
// spec: docs/spec/application/windows.md#not-disarmed

export interface HardwareAlarm {
  /** What did not confirm, by name. */
  reason: string;
  /** Epoch ms of the first failed sweep. */
  since: number;
  /** Failed sweeps so far. */
  attempts: number;
}

/** What one sweep left unconfirmed. */
export interface SweepFailure {
  mirrors?: string;
  cameras?: string;
}

/** The controller's own time without an acknowledged request before it disarms. */
export const CONTROLLER_LEASE_S = 3;

export function alarmText(alarm: HardwareAlarm): string {
  return `Could not confirm disarm: ${alarm.reason}`;
}

export function alarmTitle(alarm: HardwareAlarm): string {
  return `${alarmText(alarm)}\nRetrying while no app runs · ${alarm.attempts} tried\n` +
    `The controller switches the mirrors off ${CONTROLLER_LEASE_S} s after the last request it accepts`;
}
