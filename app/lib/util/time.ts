// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** Microseconds as integer nanoseconds, rounded to the nearest. */
export function usToNs(us: number): bigint {
  return BigInt(Math.round(us * 1000));
}

/** Nanoseconds as whole microseconds, truncated toward zero. */
export function nsToUs(ns: bigint): number {
  return Number(ns / 1000n);
}
