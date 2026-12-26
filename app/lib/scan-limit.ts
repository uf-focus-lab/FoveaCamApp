// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// spec: docs/spec/application/mirror-link.md#scan-limit
import type { ScanTiming } from "core/Motion";

export type ScanLimit = keyof ScanTiming["limitUse"];

/** The planner's scan tolerance, d (kernel `Tolerance::scan_d`): about half a fovea pixel. */
export const SCAN_TOLERANCE_D = 3;
/** The least share of the period to expose at 1°, in percent. */
export const VALID_TARGET = 50;
/** Judged on the percent shown, so the number and its mark agree. */
export const windowShort = (fraction: number) => Math.round(fraction * 100) < VALID_TARGET;

/** The limit the command uses most of, where the scan pays for one: its sweeps fill less than
 *  half the period, or it is flown looser or smaller than asked. */
export function scanLimit({ validFraction, reach, residualD, limitUse }:
  Pick<ScanTiming, "validFraction" | "reach" | "residualD" | "limitUse">): ScanLimit | null {
  if (!windowShort(validFraction) && reach >= 1 && residualD <= SCAN_TOLERANCE_D) return null;
  const [name, use] = (Object.entries(limitUse) as [ScanLimit, number][]).reduce((a, b) => b[1] > a[1] ? b : a);
  return use > 0 ? name : null;
}
