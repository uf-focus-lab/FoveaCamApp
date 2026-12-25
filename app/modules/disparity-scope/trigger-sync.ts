// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The MATCH-JOIN-coupled trigger-sync decisions for disparity-scope (spec
// §trigger-sync): the pair window derived from the trigger budget and the
// engaged staleness scale. The generic pure core (engage preconditions, rate
// window, failure line, op chain, TriggerTelemetry) lives in @lib/trigger-sync,
// shared with manual-control. Types-only so the session's gates unit-test
// without the session (trigger-sync.test.ts).

/** How far apart a free-running pair of matches may arrive. */
export const MATCH_STALE_MS = 300;

/** Pair window (ns) = half the trigger interval. */
export function pairWindowNs(minIntervalMs: number): number {
  return (minIntervalMs * 1e6) / 2;
}

/** Engaged staleness AGE bound: triggered pairs arrive at the scheduler's
 *  interval, not the free-run frame rate, so the free-run horizon would flag
 *  a healthy slow cadence as stale. Seq-gap bound is unchanged (frames are
 *  frames). Free-run keeps {@link MATCH_STALE_MS}. */
export function matchStaleMsFor(
  engaged: boolean,
  minIntervalMs: number | null,
): number {
  return engaged && minIntervalMs !== null
    ? Math.max(MATCH_STALE_MS, 4 * minIntervalMs)
    : MATCH_STALE_MS;
}
