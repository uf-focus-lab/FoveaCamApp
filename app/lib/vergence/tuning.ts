// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The vergence loop's SHARED tuning surface — one share per quantity, the
// match knobs, and the physical saturation limits. Both apps that run the
// fovea-into-wide template-match loop expose these identically (same keys,
// same defaults, same drawer block), so a rig operator reads one control panel.
// Pure data. spec: docs/spec/application/disparity-scope.md#control-law

/** The law takes no more of the error in one step. */
export const MOST_SHARE = 0.6;

/** The share of its measured error that a step of the loop takes, per quantity. */
export type Gains = { pan: number; depth: number; v_shift: number };

/** Their sliders. */
export const GAINS: readonly { key: keyof Gains; label: string; title: string; range: readonly [number, number]; step: number }[] = [
  { key: "pan", label: "Pan", title: "Centring: share of the measured error taken per step", range: [0, MOST_SHARE], step: 0.01 },
  { key: "depth", label: "Depth", title: "Horizontal disparity: share of the measured error taken per step", range: [0, MOST_SHARE], step: 0.01 },
  { key: "v_shift", label: "Vertical", title: "Vertical disparity: share of the measured error taken per step", range: [0, MOST_SHARE], step: 0.01 },
];

// Physical saturation limits, shared by the sessions and the renderers (slider ranges).
export const VERGE_MIN_DISTANCE_MM = 150;
export const SHIFT_LIMIT_DEG = 5;
export const VSHIFT_LIMIT_DEG = 2;

/** The tuning every vergence-loop app carries. Apps may EXTEND it with their
 *  own knobs (disparity-scope adds a convergence `timeout`). */
export type VergenceTuning = Gains & {
  /** Fovea-tile match scale in [0, 1] (0 = coarse/fast, 1 = full detail). */
  scale: number;
  /** Min score in [-1, 1] required to trust a correction; the needle of the rig scores 0.05 in noise. */
  min_score: number;
  /** Guide-strip expansion around the target tile. */
  expand_x: number;
  expand_y: number;
};

export const DEFAULT_VERGENCE_TUNING: VergenceTuning = {
  pan: 0.5,
  depth: 0.5,
  v_shift: 0.5,
  scale: 0,
  min_score: 0.15,
  expand_x: 3.0,
  expand_y: 2.0,
};
