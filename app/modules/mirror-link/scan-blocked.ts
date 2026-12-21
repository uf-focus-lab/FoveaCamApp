// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { ScanRefusal } from "./contract";

const REASONS: [RegExp, string][] = [
  [/no camera triple/i, "no cameras"],
  [/no controller/i, "no controller"],
  [/calibration not loaded/i, "uncalibrated"],
  [/maximum frame rate/i, "camera rate"],
  [/readout|cadence/i, "readout"],
  [/exposure|ExposureMode|trigger/i, "exposure"],
  [/pipe/i, "pipes"],
  [/cancelled/i, "cancelled"],
];

/** The status line of a scan that did not start or was stopped: the named
 *  reason, the eye and planner fault for a refused plan. */
export function scanBlockedText(reason: string, kind: "refused" | "stopped" | null,
    refused: Record<"L" | "R", ScanRefusal | null>): string {
  if (kind === "stopped") return "idle — stopped";
  const side = /\b([LR]) planner refused/.exec(reason)?.[1] as "L" | "R" | undefined;
  if (side) return `idle — ${side} ${refused[side]?.fault ?? "refused"}`;
  const named = REASONS.find(([pattern]) => pattern.test(reason));
  return `idle — ${named ? named[1] : "refused"}`;
}
