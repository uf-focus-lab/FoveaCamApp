// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the target detector's results become: one averaged picture of a camera,
// the solver's record of it, and the next exposure.
// spec: docs/spec/application/calibrate-rig.md#capture

import type { Point2d } from "core/Geometry";
import type { TargetDetectorResult } from "core/Vision";
import { median } from "@lib/dense";
import type { RigFrame } from "@lib/rig-model";
import { targetMm, type TargetLayout } from "@lib/target-pattern";

/** Results of a picture. */
export const RESULTS = 4;
/** Wide dots of one pose that the solver takes; more add time, not precision. */
const WIDE_DOTS = 1000;

export interface Look {
  results: TargetDetectorResult[];
  /** Mean centroid of every dot that all results have. */
  dots: Map<number, Point2d>;
  /** Of a mean, px. */
  sigma: number;
  /** The display point at the frame's centre, mm; null when no result names one. */
  middle: Point2d | null;
  /** Fewest markers of a result. */
  markers: number;
  /** Median, of full scale. */
  peak: number;
}

const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length;

/** The centroids alone, never their `shift`: the solver takes the tilt's part from the radius. */
export function averaged(results: TargetDetectorResult[], layout: TargetLayout): Look {
  const sums = new Map<number, { x: number; y: number; n: number }>();
  for (const { dots: { ids, xy } } of results) ids.forEach((id, i) => {
    const sum = sums.get(id) ?? { x: 0, y: 0, n: 0 };
    sum.x += xy[2 * i]!; sum.y += xy[2 * i + 1]!; sum.n++;
    sums.set(id, sum);
  });
  const n = results.length, middles = results.flatMap(r => (r.middle ? [r.middle] : []));
  return {
    results,
    dots: new Map([...sums].filter(([, s]) => s.n === n).map(([id, s]) => [id, { x: s.x / n, y: s.y / n }])),
    sigma: median(results.map(r => median(r.dots.sigma))) / Math.sqrt(n),
    middle: middles.length ? targetMm(layout, { u: mean(middles.map(m => m.u)), v: mean(middles.map(m => m.v)) }) : null,
    markers: Math.min(...results.map(r => r.markers.length)),
    peak: median(results.map(r => median(r.dots.peak))),
  };
}

/** How far the dots two pictures share have moved together, px. */
export function shiftBetween(a: ReadonlyMap<number, Point2d>, b: ReadonlyMap<number, Point2d>): number {
  const dx: number[] = [], dy: number[] = [];
  for (const [id, p] of a) {
    const q = b.get(id);
    if (q) { dx.push(q.x - p.x); dy.push(q.y - p.y); }
  }
  return dx.length ? Math.hypot(median(dx), median(dy)) : Infinity;
}

export const dotsOf = ({ dots: { ids, xy } }: TargetDetectorResult): Map<number, Point2d> =>
  new Map(Array.from(ids, (id, i) => [id, { x: xy[2 * i]!, y: xy[2 * i + 1]! }]));

/** The solver's record of a picture; the wide view thinned evenly over the lattice. */
export function rigFrame(look: Look, layout: TargetLayout, at: Pick<RigFrame, "camera" | "placement" | "pose" | "visit" | "command" | "volts" | "byHand">): RigFrame {
  const every = at.camera === "C" ? Math.ceil(Math.sqrt(look.dots.size / WIDE_DOTS)) : 1;
  const kept = [...look.dots].filter(([id]) => (id % layout.columns) % every === 0 && Math.floor(id / layout.columns) % every === 0);
  const place = new Map(layout.dots.map(d => [d.id, d]));
  return {
    ...at, radius: (layout.dot * layout.pitchMm) / 2, sigma: look.sigma,
    dots: Float64Array.from(kept.flatMap(([id, p]) => {
      const { x, y } = targetMm(layout, place.get(id)!);
      return [x, y, p.x, p.y];
    })),
  };
}

// ---- exposure ------------------------------------------------------------------

/** Of the display, assumed: an exposure of whole refreshes sees every part of the panel lit alike. */
export const REFRESH_US = 1e6 / 60;
/** Even, so that half the exposure is whole refreshes too. */
const FEWEST = 2, MOST = 6;
const PEAK = { low: 0.5, aim: 0.65, high: 0.8 };
/** Brightness steps when the picture does not tell how far off it is. */
const DARKER = 0.4, BRIGHTER = 2.5;

export interface Exposure {
  refreshes: number;
  gainDb: number;
}

const gainOf = (db: number) => 10 ** (db / 20);

/** The exposure to try next; `keep` when this one will do, `too_bright` when the camera cannot go darker. */
export function nextExposure(now: Exposure, result: Pick<TargetDetectorResult, "fault" | "dots">, gainDb: { min: number; max: number }): Exposure | "keep" | "too_bright" {
  const over = result.fault === "overexposed", seen = result.dots.peak.length > 0, peak = seen ? median(result.dots.peak) : 0;
  if (seen && !over && peak >= PEAK.low && peak <= PEAK.high) return "keep";
  if (over && now.refreshes === FEWEST && now.gainDb <= gainDb.min + 0.1) return "too_bright";
  const want = now.refreshes * gainOf(now.gainDb) * (over ? DARKER : seen ? PEAK.aim / peak : BRIGHTER);
  const refreshes = Math.min(Math.max(2 * Math.floor(want / gainOf(gainDb.min) / 2), FEWEST), MOST);
  const next = { refreshes, gainDb: Math.min(Math.max(20 * Math.log10(want / refreshes), gainDb.min), gainDb.max) };
  return next.refreshes === now.refreshes && Math.abs(next.gainDb - now.gainDb) < 0.1 ? "keep" : next;
}
