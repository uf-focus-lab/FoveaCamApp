// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What an eye flies, as the views, captures and accessories read it.
// spec: docs/spec/application/mirror-link.md#parts

import { exposureFeasibility, type TimingLimits } from "@lib/camera-timing";
import type { Eye } from "@lib/eyes";
import { scanLimit } from "@lib/scan-limit";
import type { ScanTelemetry } from "./contract";
import type { EyeRun } from "./eye-run";
import { zigzagMetadata } from "./raster-timing";
import { scanResidual } from "./residual";
import { exposedSpan } from "./scan-program";

/** `focalPx`: the fovea's focal length at neutral aim, in its frame's pixels. */
export function eyeReadout(side: Eye, { plan, applied, timing }: Pick<EyeRun, "plan" | "applied" | "timing">, limits: TimingLimits, focalPx: number | null): ScanTelemetry {
  const p = plan.profile;
  const reasons = exposureFeasibility(applied.windows, applied.periodUs, timing, limits).map(r => r.detail);
  return {
    mode: plan.mode, hz: plan.hz,
    amp_deg: p.scan_mode === "zigzag" ? p.zigzag_amp_x : p.scan_amp,
    period_us: applied.periodUs,
    ...(p.scan_mode === "zigzag" ? { zigzag: zigzagMetadata(p) } : {}),
    windows: applied.windows.map(w => ({ t_offset_us: w.tOffsetUs, pulse_us: w.pulseUs })),
    batches: applied.batches,
    drawn: { row_us: applied.timing.rowUs, pitch_us: applied.timing.rowUs + applied.timing.turnUs, limit_use: applied.timing.limitUse },
    valid_fraction: applied.validFraction,
    fastest: applied.timing.fastest,
    residual: scanResidual({
      reach: applied.timing.reach, span: exposedSpan(applied), focalPx,
      // The planner gives no spread for a repeating scan.
      departures: [{ rad: applied.timing.residualRad, d: applied.timing.residualD }],
    }),
    limited_by: scanLimit(applied.timing),
    exposure_mode: timing.exposure_mode,
    exposure_us: { L: side === "L" ? timing.exposure_us : 0, R: side === "R" ? timing.exposure_us : 0 },
    frame_rate: { L: side === "L" ? timing.frame_rate : 0, R: side === "R" ? timing.frame_rate : 0 },
    mismatch: reasons.length > 0, mismatch_reason: reasons.length ? reasons.join("; ") : null,
  };
}

/** The scan as one: the left eye's, with both cameras' timing and what either cannot take. */
export function scanReadout({ L, R }: Record<Eye, ScanTelemetry>): ScanTelemetry {
  return {
    ...L,
    exposure_us: { L: L.exposure_us.L, R: R.exposure_us.R },
    frame_rate: { L: L.frame_rate.L, R: R.frame_rate.R },
    mismatch: L.mismatch || R.mismatch,
    mismatch_reason: [...new Set([L.mismatch_reason, R.mismatch_reason])].filter(Boolean).join("; ") || null,
  };
}
