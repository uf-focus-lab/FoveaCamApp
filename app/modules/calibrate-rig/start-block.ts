// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What keeps a run from starting, and a calibration write from running beside one.
// spec: docs/spec/application/calibrate-rig.md

import { ConnectorError } from "@lib/connector/types";
import type { StatusView } from "@lib/motion-status";
import { haltReason } from "@orchestrator/motion-session";
import { NOT_READY, type RigFault, type RigPlatform } from "./contract";

/** The rig as `start` needs it, and why it cannot be used. */
export function rigBlock(t: { cameras: boolean; controller: boolean; lens: boolean; aimable: boolean }): RigFault | null {
  if (!t.cameras) return { code: "no_cameras", message: "The L, C and R cameras are not all connected, or another app holds them. Connect them, then Retry." };
  if (!t.controller) return { code: "no_controller", message: "The mirror controller is not connected." };
  if (!t.lens) return { code: "no_lens", message: "The wide camera has no saved lens. Run its Intrinsic calibration once." };
  return t.aimable ? null : NOT_READY;
}

export function startBlock(t: { rig: RigFault | null; display: boolean; platform: RigPlatform; motion_status: StatusView | null; running: boolean }): RigFault | null {
  if (t.running) return { code: "busy", message: "A run is in progress." };
  if (t.rig) return t.rig;
  if (!t.display) return { code: "no_display", message: "No TeleCanvas display is connected." };
  if (t.motion_status?.kind === "halted") return { code: "halted", message: haltReason(t.motion_status) };
  if (t.platform.state === "unavailable") return { code: "unavailable", message: `${t.platform.name}: ${t.platform.reason}` };
  if (t.platform.state === "ambiguous") return { code: "ambiguous_platform", message: t.platform.reason };
  return null;
}

/** One calibration write at a time, never beside a run. `changed` hears of its start;
 *  `ended` runs after it, failed or not, before its caller is answered. */
export function createCalibrationWrites({ running, changed, ended }: { running(): boolean; changed(): void; ended(): Promise<void> }) {
  let active = false, last: Promise<void> = Promise.resolve();
  return {
    get active() { return active; },
    async run(write: () => Promise<void>): Promise<void> {
      if (running() || active) throw new ConnectorError("busy", "A run is in progress.");
      active = true;
      changed();
      try {
        await (last = write());
      } finally {
        active = false;
        await ended();
      }
    },
    /** Resolves once the last write ended; its caller hears of a failure. */
    settled: () => last.catch(() => {}),
  };
}
