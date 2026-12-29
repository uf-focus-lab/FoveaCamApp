// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the views and captures read of the scan each eye flies.

import { expect, it } from "vitest";
import type { ScanTiming } from "core/Motion";
import type { TriggeredTiming } from "@lib/camera-timing";
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from "@modules/mirror-link/contract";
import { appliedScan, eyeScanPlan } from "@modules/mirror-link/scan-program";
import { eyeReadout, scanReadout } from "@modules/mirror-link/scan-readouts";

/** The planner's drawing of a 10 Hz scan: half of each turn is swept, a tenth of its size is lost. */
const DRAWN = {
  periodUs: 100_000, rows: 1, rowUs: 60_000, turnUs: 40_000, backUs: 0, sweeps: [{ startUs: 0, lengthUs: 50_000 }],
  validFraction: .5, fastest: true, reach: .9, toleranceD: 60, residualD: 55, residualRad: 4e-4,
  limitUse: { acceleration: .9, slew: .7, voltage: .1 },
} as unknown as ScanTiming;
const TIMING: TriggeredTiming = { exposure_mode: "TriggerWidth", exposure_us: 50_000, frame_rate: 12 };
const limits = (frame_rate_max = 200) => ({ frame_rate_max, readout_us: 0 });

function eye(change: Partial<ScanProfile> = {}, timing = TIMING) {
  const plan = eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode: "ellipse", scan_hz: 10, scan_amp: 1, ...change });
  return { plan, applied: appliedScan(plan, DRAWN), timing };
}

it("states an eye's scan as the planner drew it and its own camera's timing", () => {
  const left = eyeReadout("L", eye(), limits(), 10_000);
  expect(left).toMatchObject({
    mode: "ellipse", hz: 10, amp_deg: 1, period_us: 200_000, windows: [{ t_offset_us: 0, pulse_us: 50_000 }],
    drawn: { row_us: 60_000, pitch_us: 100_000, limit_use: DRAWN.limitUse }, fastest: true,
    residual: { reach: .9, errorRad: 4e-4, clean: false },
    exposure_mode: "TriggerWidth", exposure_us: { L: 50_000, R: 0 }, frame_rate: { L: 12, R: 0 },
    mismatch: false, mismatch_reason: null,
  });
  expect(left.residual.errorPx).toBeCloseTo(4);
  expect(left).not.toHaveProperty("zigzag");
  expect(eyeReadout("R", eye(), limits(), null)).toMatchObject({
    residual: { errorPx: null }, exposure_us: { L: 0, R: 50_000 }, frame_rate: { L: 0, R: 12 },
  });
});

it("gives a Snake both amplitudes", () => {
  const snake = eyeReadout("L", eye({ scan_mode: "zigzag", zigzag_amp_x: 2, zigzag_amp_y: 3 }), limits(), null);
  expect(snake).toMatchObject({ mode: "zigzag", amp_deg: 2, zigzag: { amp_x_deg: 2, amp_y_deg: 3 } });
});

it("as one scan has both cameras' timing, and names once what either cannot take", () => {
  const slow = { ...TIMING, exposure_us: 40_000, frame_rate: 4 };
  const L = eyeReadout("L", eye(), limits(), null);
  const R = eyeReadout("R", eye({}, slow), limits(4), null);
  expect(R.mismatch_reason).toBe("5.0 Hz above the maximum 4 Hz");
  expect(scanReadout({ L, R })).toEqual({
    ...L, exposure_us: { L: 50_000, R: 40_000 }, frame_rate: { L: 12, R: 4 }, mismatch: true, mismatch_reason: R.mismatch_reason,
  });
  const slowL = eyeReadout("L", eye(), limits(4), null);
  expect(scanReadout({ L: slowL, R }).mismatch_reason).toBe(R.mismatch_reason);
  expect(scanReadout({ L, R: eyeReadout("R", eye(), limits(), null) })).toMatchObject({ mismatch: false, mismatch_reason: null });
});
