// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rate this window's display can show frames at.
// spec: docs/spec/orchestration/core-streams.md#demand

const INTERVALS = 12, GIVE_UP_MS = 500;
/** A hidden window gets no animation frames to measure by. */
const UNMEASURED_HZ = 120;

export function rateOf(frameTimesMs: readonly number[]): number {
  const intervals = frameTimesMs.slice(1).map((at, i) => at - frameTimesMs[i]!).sort((a, b) => a - b);
  const median = intervals[intervals.length >> 1];
  return median && median > 0 ? Math.max(30, Math.round(1000 / median)) : UNMEASURED_HZ;
}

let measured: Promise<number> | undefined;

/** Measured once per window, from its animation frames. */
export function displayRate(): Promise<number> {
  measured ??= new Promise((resolve) => {
    if (typeof requestAnimationFrame === "undefined") return resolve(UNMEASURED_HZ);
    const times: number[] = [];
    const giveUp = setTimeout(() => {
      measured = undefined;
      resolve(UNMEASURED_HZ);
    }, GIVE_UP_MS);
    const tick = (at: number) => {
      times.push(at);
      if (times.length <= INTERVALS) return void requestAnimationFrame(tick);
      clearTimeout(giveUp);
      resolve(rateOf(times));
    };
    requestAnimationFrame(tick);
  });
  return measured;
}
