// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** No display is slower: a lower reading is a busy window. */
const FLOOR_HZ = 60;

/** A busy window only ever stretches intervals, so the shorter ones tell. */
export function rateOf(frameTimesMs: readonly number[]): number | undefined {
  const intervals = frameTimesMs.slice(1).map((at, i) => at - frameTimesMs[i]!).sort((a, b) => a - b);
  const short = intervals[intervals.length >> 2];
  return short && short > 0 ? Math.max(FLOOR_HZ, Math.round(1000 / short)) : undefined;
}
