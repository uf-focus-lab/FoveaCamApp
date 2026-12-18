// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { TargetExposure } from "./contract";

/** Exposure rate and longest gap of one target, from its recent records on
 *  the host clock. */
export function tourRates(exposures: readonly TargetExposure[], id: string) {
  const own = exposures.filter(e => e.id === id);
  const times = own.flatMap(e => e.record.triggerNs === null ? [] : [Number(e.record.triggerNs) / 1e6]);
  const failed = own.filter(e => e.record.status !== "Ok").length;
  if (times.length < 2) return { hz: null, maxGapMs: null, failed };
  let maxGapMs = 0;
  for (let i = 1; i < times.length; i++) maxGapMs = Math.max(maxGapMs, times[i] - times[i - 1]);
  const spanMs = times.at(-1)! - times[0];
  return { hz: spanMs > 0 ? 1000 * (times.length - 1) / spanMs : null, maxGapMs, failed };
}
