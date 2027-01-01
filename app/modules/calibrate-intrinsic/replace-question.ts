// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { formatDateTime } from "@lib/format";
import type { CalibrationView } from "./contract";

/** What Calibrate asks before it replaces the calibration in force; null when none is. A record that no longer reads is in force too. */
export function replaceQuestion(view: Pick<CalibrationView, "fov" | "rms" | "calibrated_at"> | null | undefined): string | null {
  if (!view || (!view.fov && !view.calibrated_at)) return null;
  const known = [view.rms != null && `${view.rms.toFixed(3)} px`, view.calibrated_at && formatDateTime(view.calibrated_at).split(" ")[0]].filter(Boolean);
  return `Replace ${known.join(" · ") || "the calibration"}`;
}
