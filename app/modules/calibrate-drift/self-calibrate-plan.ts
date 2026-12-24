// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Where a self-calibration looks and what its matches mean, as plain functions.
// Angles are wide-frame: x right, y down, rad; directions are their tangents.
// spec: docs/spec/application/calibration.md#self-calibration

import type { Point2d, Size } from "core/Geometry";
import type { PlatformAngles, PlatformBox } from "@modules/calibrate-extrinsic/contract";
import { serpentine } from "@modules/calibrate-extrinsic/sequence-plan";
import { DRIFT_NOISE, type DriftNoise, type MatchSample, type Residual } from "@lib/drift-solve";
import { EYES, type Eye } from "@lib/eyes";
import { withDrift, withoutDrift, type EyeDrifts } from "@lib/pointing-drift";
import type { TileMatchAnswer, TileMatchRequest } from "@lib/tile-match";
import type { ResidualArrow } from "./contract";

const DEG = 180 / Math.PI;
/** Half the span of the pose grid, rad. */
export const GRID_RANGE: Point2d = { x: 0.13, y: 0.11 };
export const GRID_SIDE = 5;
export const MAX_GRID_SIDE = 9;

/** Nearest scene the eyes search for, mm. */
export const MIN_DEPTH_MM = 1000;
/** How far a match may lie from the predicted ray, tangent. */
const SLACK: Point2d = { x: 8e-3, y: 15e-3 };

/** Features this close to the wide axis lie on the target of known range, tangent. */
const TARGET_RADIUS = 5e-3;
/** Pitch of the extra looks at that target, rad: further apart than two looks may merge. */
const TARGET_PITCH: Point2d = { x: 8e-3, y: 6e-3 };
/** Relief of that target, mm: each feature's own part of the range error. */
const RELIEF_MM = 10;
/** Sigma of a range typed by the operator, mm, and as a part of it: whichever is larger. */
const RANGE_SIGMA_MM = 10;
const RANGE_SIGMA_PART = 2e-3;
/** The same as an error of 1/Z, 1/mm. */
export const rangeSigma = (mm: number): number => Math.max(RANGE_SIGMA_MM, RANGE_SIGMA_PART * mm) / mm ** 2;

/** Fovea tiles against the wide view scatter by 0.01 to 0.04 mrad on recorded captures. */
export const TILE_NOISE: DriftNoise = { ...DRIFT_NOISE, fovea: 0.04e-3 };

export const MAX_ARROWS = 400;

/** One place both eyes look at. `point` is its index in the grid; an extra look at the known target has none. */
export interface Look {
  gaze: Point2d;
  point: number | null;
}

/** The box as the map draws it: degrees, tilt up. */
export const boxOf = ({ x, y }: Point2d): PlatformBox => ({ pan: [-x * DEG, x * DEG], tilt: [-y * DEG, y * DEG] });
const gazeOf = ({ pan, tilt }: PlatformAngles): Point2d => ({ x: pan / DEG, y: -tilt / DEG });

/** The range, shrunk about the axis until every corner is in reach of both eyes. */
export function clipRange(range: Point2d, reaches: (gaze: Point2d) => boolean): Point2d {
  const fits = (k: number) => [-1, 1].every(sx => [-1, 1].every(sy => reaches({ x: sx * k * range.x, y: sy * k * range.y })));
  if (fits(1)) return range;
  let low = 0, high = 1;
  for (let i = 0; i < 12; i++) {
    const middle = (low + high) / 2;
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return { x: range.x * low, y: range.y * low };
}

/** The grid row by row, then eight looks around a target of known range on the axis. */
export function planLooks(range: Point2d, cols: number, rows: number, knownRange: boolean): { looks: Look[]; points: PlatformAngles[] } {
  const points = serpentine(boxOf(range), cols, rows);
  const looks: Look[] = points.map((at, point) => ({ gaze: gazeOf(at), point }));
  if (knownRange)
    for (const y of [-1, 0, 1])
      for (const x of [-1, 0, 1])
        if (x || y || !looks.some(({ gaze }) => Math.hypot(gaze.x, gaze.y) < 1e-6))
          looks.push({ gaze: { x: x * TARGET_PITCH.x, y: y * TARGET_PITCH.y }, point: null });
  return { looks, points };
}

const sign = (eye: Eye) => (eye === "L" ? 1 : -1);

/** Raw own angles that put both eyes on the point at `gaze` and 1/Z `inverseDepth` (1/mm). */
export function aimAt(gaze: Point2d, inverseDepth: number, baselineMm: number, saved: EyeDrifts): Record<Eye, Point2d> {
  const of = (eye: Eye) =>
    withoutDrift({ x: Math.atan(Math.tan(gaze.x) + (sign(eye) * baselineMm * inverseDepth) / 2), y: gaze.y }, saved[eye]);
  return { L: of("L"), R: of("R") };
}

/** Wide px ⇄ direction, and what it takes to read a fovea pixel. */
export interface MatchView {
  toDirection(pixel: Point2d): Point2d;
  toPixel(direction: Point2d): Point2d;
  /** Where the direction lies in the camera's own frame, lens distortion included. */
  toFrame(direction: Point2d): Point2d;
  homography(eye: Eye, raw: Point2d): number[];
  foveaSize: Record<Eye, Size>;
  /** Wide focal length, px. */
  focal: Point2d;
  zoom: Record<Eye, number>;
}

/** Where the wide view may show what an eye at `raw` looks at: every depth, or the one that is known. */
export function lookWindow(eye: Eye, raw: Point2d, inverseDepth: number | null, baselineMm: number, saved: EyeDrifts, view: MatchView): TileMatchRequest["look"] {
  const seen = withDrift(raw, saved[eye]), ray = { x: Math.tan(seen.x), y: Math.tan(seen.y) };
  const parallax = (inverse: number) => ray.x - (sign(eye) * baselineMm * inverse) / 2;
  const ends = inverseDepth === null ? [parallax(0), parallax(1 / MIN_DEPTH_MM)] : [parallax(inverseDepth)];
  const low = view.toPixel({ x: Math.min(...ends) - SLACK.x, y: ray.y - SLACK.y });
  const high = view.toPixel({ x: Math.max(...ends) + SLACK.x, y: ray.y + SLACK.y });
  return { x: [low.x, high.x], y: [low.y, high.y] };
}

const MIN_FRAME_SCORE = 0.5;
const MIN_LEAD = 0.05;

/** The eye was found, and nowhere else as well. */
export const located = ({ frame }: Pick<TileMatchAnswer, "frame">): boolean =>
  !!frame && frame.score >= MIN_FRAME_SCORE && frame.score - frame.second >= MIN_LEAD;

/** 1/Z (1/mm) from where both frames lie, within what the search covers. */
export function inverseDepthOf(at: Record<Eye, Point2d>, raw: Record<Eye, Point2d>, baselineMm: number, saved: EyeDrifts, view: MatchView): number {
  const shift = (eye: Eye) => Math.tan(withDrift(raw[eye], saved[eye]).x) - view.toDirection(at[eye]).x;
  return Math.min(1 / MIN_DEPTH_MM, Math.max(0, (shift("L") - shift("R")) / baselineMm));
}

const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]!;

/** One pose's samples: each tile once, at the median of the frames, if most frames have it. */
export function samplesOf(pose: number, answers: Record<Eye, TileMatchAnswer[]>, raw: Record<Eye, Point2d>, view: MatchView,
                          knownRangeMm: number | null): MatchSample[] {
  return EYES.flatMap(eye => {
    const frames = answers[eye], h = view.homography(eye, raw[eye]);
    const cx = view.foveaSize[eye].width / 2, cy = view.foveaSize[eye].height / 2, w = h[6]! * cx + h[7]! * cy + h[8]!;
    const center = { x: (h[0]! * cx + h[1]! * cy + h[2]!) / w, y: (h[3]! * cx + h[4]! * cy + h[5]!) / w };
    const byTile = new Map<number, TileMatchAnswer["tiles"]>();
    for (const { tiles } of frames) for (const tile of tiles) byTile.set(tile.id, [...(byTile.get(tile.id) ?? []), tile]);
    return [...byTile].flatMap(([id, seen]): MatchSample[] => {
      if (2 * seen.length <= frames.length) return [];
      const wide = view.toDirection(seen[0]!.wide);
      return [{
        pose, feature: id, eye, angle: raw[eye], wide,
        offset: {
          x: (median(seen.map(t => t.fovea.x)) - center.x) / (view.focal.x * view.zoom[eye]),
          y: (median(seen.map(t => t.fovea.y)) - center.y) / (view.focal.y * view.zoom[eye]),
        },
        ...(knownRangeMm && Math.hypot(wide.x, wide.y) < TARGET_RADIUS && {
          inverseRange: { value: 1 / knownRangeMm, sigma: RELIEF_MM / knownRangeMm ** 2 },
        }),
      }];
    });
  });
}

/** Residuals as arrows over the wide frame, thinned evenly to `MAX_ARROWS`. */
export function arrowsOf(residuals: readonly Residual[], view: Pick<MatchView, "toFrame" | "focal">): ResidualArrow[] {
  const step = Math.max(1, residuals.length / MAX_ARROWS);
  const { focal } = view, px = ({ x, y }: Point2d) => ({ x: x * focal.x, y: y * focal.y });
  return Array.from({ length: Math.min(residuals.length, MAX_ARROWS) }, (_, i) => {
    const { eye, wide, before, after, inlier } = residuals[Math.floor(i * step)]!;
    return { eye, at: view.toFrame(wide), before: px(before), after: px(after), inlier };
  });
}
