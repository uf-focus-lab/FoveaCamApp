// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The poses of a fit in the order to look at them.
// spec: docs/spec/application/calibrate-extrinsic.md#fit-review

import type { Eye } from "@lib/eyes";
import type { FinStats } from "./contract";

/** A residual this many times the eye's RMS is marked: about one in fifty of a clean fit reaches it. */
export const OUTLIER_RMS = 2;

export interface ReviewRow {
  /** Of the record, from 0. */
  index: number;
  /** Volts between the fit's prediction and the recorded pose; null before a fit. */
  residual: Record<Eye, number | null>;
  outlier: Record<Eye, boolean>;
}

type Fit = Pick<FinStats, "residuals" | "rmsL" | "rmsR">;

/** One row per pose, the worst eye's residual first; as captured while there is no fit. */
export function reviewRows(count: number, fit: Fit | null): ReviewRow[] {
  const beyond = (residual: number | null, rms: number | null) => residual !== null && rms !== null && residual > OUTLIER_RMS * rms;
  const worst = ({ residual }: ReviewRow) => Math.max(residual.L ?? -1, residual.R ?? -1);
  return Array.from({ length: count }, (_, index): ReviewRow => {
    const { L = null, R = null } = fit?.residuals[index] ?? {};
    return { index, residual: { L, R }, outlier: { L: beyond(L, fit?.rmsL ?? null), R: beyond(R, fit?.rmsR ?? null) } };
  }).sort((a, b) => worst(b) - worst(a) || a.index - b.index);
}
