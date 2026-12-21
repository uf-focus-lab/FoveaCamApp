// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { TargetExposure } from "./contract";

/** The span a rate covers, back from the tour's newest exposure; with no
 *  exposure arriving for this long, rates show none. */
export const RATE_WINDOW_MS = 3_000;

const triggerMs = (e: TargetExposure) => e.record.triggerNs === null ? null : Number(e.record.triggerNs) / 1e6;

/** Exposure rate and longest gap of one target over the rate window, and its
 *  failures and deadline skips among the recent records, on the host clock. */
export function tourRates(exposures: readonly TargetExposure[], id: string) {
  const own = exposures.filter(e => e.id === id);
  let newestMs = -Infinity;
  for (const e of exposures) newestMs = Math.max(newestMs, triggerMs(e) ?? -Infinity);
  const times = own.flatMap(e => {
    const ms = triggerMs(e);
    return ms === null || ms < newestMs - RATE_WINDOW_MS ? [] : [ms];
  });
  const skipped = own.filter(e => e.record.status === "Skipped").length;
  const failed = own.filter(e => e.record.status !== "Ok").length - skipped;
  if (times.length < 2) return { hz: null, maxGapMs: null, failed, skipped };
  let maxGapMs = 0;
  for (let i = 1; i < times.length; i++) maxGapMs = Math.max(maxGapMs, times[i] - times[i - 1]);
  const spanMs = times.at(-1)! - times[0];
  return { hz: spanMs > 0 ? 1000 * (times.length - 1) / spanMs : null, maxGapMs, failed, skipped };
}

/** Tour loops per second: every target in the tour flies once a loop, so the
 *  fastest target's rate; a refused or lost target flies less often. */
export function loopRate(exposures: readonly TargetExposure[]) {
  let hz: number | null = null;
  for (const id of new Set(exposures.map(e => e.id))) {
    const rate = tourRates(exposures, id).hz;
    if (rate !== null && (hz === null || rate > hz)) hz = rate;
  }
  return hz;
}
