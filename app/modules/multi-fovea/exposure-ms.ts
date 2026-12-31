// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Exposures are kept in whole µs and shown in ms, as on every camera tile.

/** Down to 1 µs, so that a field takes and shows all that is kept. */
export const EXPOSURE_DIGITS = 3;
/** 100 µs. */
export const EXPOSURE_STEP_MS = 0.1;
export const msOf = (us: number) => us / 1000;
export const usOf = (ms: number) => Math.round(ms * 1000);
/** The bounds in whole µs, never past the camera's. */
export const msBounds = ({ min, max }: { min: number; max: number }) => ({ min: msOf(Math.ceil(min)), max: msOf(Math.floor(max)) });
