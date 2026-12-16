// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { CheckerReadout } from "@lib/checker-decoder";
import type { RingReadout } from "@lib/ring-code";

export function decoderEmptyCaption(scanning: boolean, readout: RingReadout | null | undefined, frozen = false): string {
  if (!scanning) return "Scan is idle";
  if (!readout) return frozen ? "No decoded grid" : "Waiting for frame";
  return (readout.grid ?? readout).reason ?? "Grid unavailable";
}

export function checkerFailureCaption(reason: CheckerReadout["reason"]): string {
  return reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : "Lattice unavailable";
}
