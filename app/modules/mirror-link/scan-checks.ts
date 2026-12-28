// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Whether a scan may start, and whether the armed cameras can take it.
// spec: docs/spec/application/mirror-link.md#lifecycle

import { exposureFeasibility, type TimingLimits, type TriggeredTiming } from "@lib/camera-timing";
import type { Eye } from "@lib/eyes";
import { MotionStatusError, type MotionStatus } from "@lib/motion-status";
import type { AppliedScan } from "./scan-program";

/** The first reason against a Start, null for none. Each is asked only once the ones
 *  before it hold. A null `status`: `steerable` told the operator itself. */
export function startRefusal(ask: {
  cameras(): boolean;
  controller(): boolean;
  steerable(): boolean;
  calibrated(): boolean;
}): { status: MotionStatus | null } | null {
  if (!ask.cameras()) return { status: { kind: "noCameras" } };
  if (!ask.controller()) return { status: { kind: "noController" } };
  if (!ask.steerable()) return { status: null };
  if (!ask.calibrated()) return { status: { kind: "uncalibrated", detail: "mirror" } };
  return null;
}

/** A scan faster than the camera never starts; a Snake, whose rows are
 *  its data, and a Ring that cannot expose one orbit never start either.
 *  Any other reason runs with a warning. */
export function validateTiming(eye: Eye, scan: AppliedScan, timing: TriggeredTiming, limits: TimingLimits): void {
  const mode = scan.plan.mode;
  const refused = exposureFeasibility(scan.windows, scan.periodUs, timing, limits)
    .find(r => r.kind === "cameraRate" || mode === "zigzag" || mode === "ellipse" && r.kind === "exposure");
  if (refused) throw new MotionStatusError({ ...refused, eye });
}
