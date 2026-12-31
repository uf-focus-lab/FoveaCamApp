// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Exposures are kept in whole µs and shown in ms, as on every camera tile.

export const EXPOSURE_DIGITS = 2;
/** 100 µs. */
export const EXPOSURE_STEP_MS = 0.1;
export const msOf = (us: number) => us / 1000;
export const usOf = (ms: number) => Math.round(ms * 1000);
/** The µs bounds as the field can say them: never past the camera's. */
export const msBounds = ({ min, max }: { min: number; max: number }) => ({ min: Math.ceil(min / 10) / 100, max: Math.floor(max / 10) / 100 });
