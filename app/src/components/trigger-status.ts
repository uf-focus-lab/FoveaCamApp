// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the capture mode of an app with trigger sync does now, for its mark between the foveas and its row.
import type { StatusView } from "@lib/motion-status";
import { triggerWaiting, waitsForExposure, type TriggerTelemetry } from "@lib/trigger-sync";
import type { Status } from "@src/ui/status";

export type TriggerStatus = { state: Status; text: string; title: string; /** The foveas' exposures hold it back. */ exposure?: true };

export function triggerStatus({ on, trigger, blocked, refused }: {
  on: boolean; trigger: TriggerTelemetry | null; blocked: string | null; refused?: StatusView | null;
}): TriggerStatus {
  if (!on) return { state: "idle", text: "free-run", title: "Free-run: each camera at its own rate" };
  if (refused) return { state: refused.state === "fault" ? "fault" : "warning", text: `free-run — ${refused.text}`, title: `Free-run, waiting to engage · ${refused.title}` };
  if (!trigger) {
    const { text, title } = triggerWaiting(blocked);
    return { state: "warning", text, title, ...(waitsForExposure(blocked) && { exposure: true }) };
  }
  const { hz, pulseMs, frames, rejects, timeouts } = trigger;
  // A rate needs a second of frames.
  const text = hz === null ? "paired · measuring…" : `≈ ${hz.toFixed(1)} Hz · pulse ${pulseMs.toFixed(1)} ms`;
  return { state: "ok", text, title: `Trigger sync, paired: ${text}\n${frames} frames, ${rejects} rejects, ${timeouts} timeouts` };
}
