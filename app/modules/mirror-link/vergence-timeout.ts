// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.

export const DEFAULT_AUTO_VERGENCE_TIMEOUT_S = 2;
export const AUTO_VERGENCE_TIMEOUT_RANGE = { min: 0.1, max: 30 } as const;

export function clampAutoVergenceTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    return DEFAULT_AUTO_VERGENCE_TIMEOUT_S;
  return Math.min(
    Math.max(value, AUTO_VERGENCE_TIMEOUT_RANGE.min),
    AUTO_VERGENCE_TIMEOUT_RANGE.max,
  );
}
