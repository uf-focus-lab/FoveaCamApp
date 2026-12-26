// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The vergence quantities as the session writes them: their limits, and when a silent tracker counts as stalled.
// spec: docs/spec/application/disparity-scope.md#actuation

import { clamp } from "@lib/util/math";
import type { PidReadout } from "./contract";

export { EYES } from "@lib/eyes";

/** Both eyes on the target's ray, parallel. */
export const ZERO_DOF: PidReadout = { verge: 0, panX: 0, panY: 0, v_shift: 0 };

export function clampDof(d: PidReadout, limit: { pan: number; verge: number; v_shift: number }): PidReadout {
  return {
    verge: clamp(d.verge, [0, limit.verge]),
    panX: clamp(d.panX, [-limit.pan, limit.pan]),
    panY: clamp(d.panY, [-limit.pan, limit.pan]),
    v_shift: clamp(d.v_shift, [-limit.v_shift, limit.v_shift]),
  };
}

/** The quantities `keys` of `d`: a write names only what it changes. */
export const pick = (d: PidReadout, keys: readonly (keyof PidReadout)[]): Partial<PidReadout> =>
  Object.fromEntries(keys.map(key => [key, d[key]]));

/** About five tracker periods: ten misses cover only a tracker that still answers. */
export const TRACKER_STALL_DEADLINE_MS = 150;

/** An age from a broken clock counts as stalled. */
export const trackerResultStale = (ageMs: number, deadlineMs = TRACKER_STALL_DEADLINE_MS): boolean =>
  !(ageMs >= 0 && ageMs <= deadlineMs);
