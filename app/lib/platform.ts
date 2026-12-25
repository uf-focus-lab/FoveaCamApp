// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Angles of the pan-tilt accessory that carries the rig.

/** Degrees, 0/0 where the operator zeroed it. */
export type PlatformAngles = { pan: number; tilt: number };
/** What a platform says of itself at standstill, verbatim; these fields where it has them. */
export type PlatformReport = Partial<PlatformAngles> & {
  /** Its orientation in the world, [w, x, y, z]. */
  quaternion?: number[];
  /** Turns of its motor-driven joints. */
  joints?: number[];
  [more: string]: unknown;
};
/** `[lowest, highest]` per axis. */
export type PlatformBox = { pan: [number, number]; tilt: [number, number] };
