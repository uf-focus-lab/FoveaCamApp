// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Where the platform goes and where on the display the mirrors look.
// spec: docs/spec/application/calibrate-rig.md#plan

import type { PlatformAngles, PlatformBox } from "@lib/platform";

/** Whole full motor steps of a pan: the poses of a row then have the same microstep error. */
export const GRID_STEP_DEG = 1.2;
/** Beyond it one of the mirrors can no longer look at the display. */
const REACH: PlatformBox = { pan: [-12, 12], tilt: [-8.4, 8.4] };
const HOME: PlatformAngles = { pan: 0, tilt: 0 };

export interface PlacementPlan {
  poses: PlatformAngles[];
  /** Poses also taken at half the exposure. */
  bloom: number[];
  /** What the operator does before it; null for the first. */
  before: "move_display" | "turn_display" | "tilt_display" | null;
}

const { max, min, round, ceil, floor } = Math;

function axis([low, high]: readonly [number, number], [least, most]: readonly [number, number], count: number): number[] {
  const from = ceil(max(low, least) / GRID_STEP_DEG - 1e-9), to = floor(min(high, most) / GRID_STEP_DEG + 1e-9);
  if (from > to) return [0];
  return [...new Set(Array.from({ length: count }, (_, i) => round(from + ((to - from) * i) / (count - 1))))].map(k => k * GRID_STEP_DEG);
}

/** The step that ends every move to a pose, always the same way, so that backlash is the same everywhere. */
export const leadIn = ({ pan, tilt }: PlatformAngles): PlatformAngles => ({ pan: pan - GRID_STEP_DEG, tilt });

/** Rows of constant tilt, all walked the same way, the first pose again at the end. */
export function poseGrid(limits: PlatformBox | null, side: number): PlatformAngles[] {
  const pans = axis(limits ? [limits.pan[0] + GRID_STEP_DEG, limits.pan[1]] : REACH.pan, REACH.pan, side), tilts = axis(limits?.tilt ?? REACH.tilt, REACH.tilt, side);
  const grid = tilts.flatMap(tilt => pans.map(pan => ({ pan, tilt })));
  return grid.length > 1 ? [...grid, grid[0]!] : grid;
}

/** `side`: poses across a placement. The third placement is the display turned by 180°, on a coarse grid. */
export function capturePlan({ platform, limits, placements, side = 7 }: {
  platform: boolean;
  limits: PlatformBox | null;
  placements: number;
  side?: number;
}): PlacementPlan[] {
  return Array.from({ length: placements }, (_, k) => {
    const turned = platform && k === 2;
    const poses = platform ? poseGrid(limits, turned ? min(3, side) : side) : [HOME];
    const bloom = k ? [] : [...new Set([0, floor((poses.length - 1) / 2), poses.length - 1])];
    return { poses, bloom, before: k === 0 ? null : !platform ? "tilt_display" : turned ? "turn_display" : "move_display" };
  });
}

/** Without a platform each placement is one pose, and only its tilts tell the lens from the distance. */
export const DEFAULT_PLACEMENTS = { platform: 3, alone: 6 };

/** Parts of the panel's half size. The centre comes first: it finds the eyes. */
export const VISIT_POINTS = [[0, 0], [-0.72, -0.72], [0.72, 0.72], [-0.72, 0.72], [0.72, -0.72]] as const;
