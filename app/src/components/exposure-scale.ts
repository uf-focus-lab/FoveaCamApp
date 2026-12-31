// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Exposure on a slider: its track is log10 of µs.
// spec: docs/spec/application/camera-controls.md

/** Rates at which mains light flickers, or whose exposures span whole flicker periods. */
export const FLICKER_HZ = [50, 60, 100, 120];

export const toTrack = (us: number) => Math.log10(Math.max(us, 1));
/** Whole µs, so that 1/60 s lands on 16667 and not on a rounded track step. */
export const fromTrack = (at: number) => Math.round(10 ** at);

/** Where a drag snaps, on the track: one period of each flicker rate, and round decades. */
export function exposureDetents({ min, max }: { min: number; max: number }): number[] {
  if (!(max > min)) return [];
  const us = FLICKER_HZ.map((hz) => 1e6 / hz);
  for (let decade = 1; decade <= max; decade *= 10) us.push(decade);
  return [...new Set(us)].filter((each) => each >= min && each <= max).map(toTrack);
}
