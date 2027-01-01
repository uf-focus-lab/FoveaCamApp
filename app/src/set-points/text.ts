// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

const plusSign = (v: string) => (v.startsWith("-") ? v : `+${v}`);

/** A set point as the sliders write it: x, y in degrees, the distance in metres, the shift in degrees. */
export const setPointText = (point: readonly number[]) =>
  point.map((v, i) => (i === 2 ? `${v.toFixed(2)} m` : `${plusSign(v.toFixed(2))}°`)).join(", ");
