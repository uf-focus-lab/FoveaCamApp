// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Angles of the pan-tilt accessory that carries the rig.

/** Degrees, 0/0 where the operator zeroed it. */
export type PlatformAngles = { pan: number; tilt: number };
/** `[lowest, highest]` per axis. */
export type PlatformBox = { pan: [number, number]; tilt: [number, number] };
