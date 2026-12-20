// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** Padding, gap and border of a number field around its value and unit. */
const FIELD_CHROME_PX = 24;

/** Width of a slider's number field that shows its widest value and unit. */
export function visitFieldWidth(min: number, max: number, digits: number, unit = "") {
  const chars = Math.max(...[min, max].map(value => value.toFixed(digits).length));
  return `calc(${chars + unit.length}ch + ${FIELD_CHROME_PX}px)`;
}
