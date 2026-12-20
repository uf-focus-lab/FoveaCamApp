// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { detectSpots, spread, type Spot } from "./analysis";
import type { FrameAnalysis } from "./rig";
import type { DynamicsRaster } from "./types";

/** Spots kept per frame; more regions than this is a cluttered scene. */
const MAX_SPOTS = 16;
/** A spot clears the background by this many robust sigmas. */
const NOISE_SIGMAS = 8;
/** Lit pixels a spot needs; isolated hot pixels never qualify. */
const MIN_SPOT_PIXELS = 4;

/** Median and robust sigma (scaled MAD) of a frame's pixels. */
export function noiseFloor({ pixels, max }: DynamicsRaster) {
  const counts = new Uint32Array(max + 1);
  let n = 0;
  for (let i = 0; i < pixels.length; i += 3) { counts[Math.min(max, pixels[i])]++; n++; }
  const quantile = (hist: Uint32Array, q: number) => {
    let seen = 0;
    for (let v = 0; v < hist.length; v++) if ((seen += hist[v]) > q * n) return v;
    return hist.length - 1;
  };
  const median = quantile(counts, 0.5);
  const deviations = new Uint32Array(max + 1);
  counts.forEach((c, v) => { if (c) deviations[Math.abs(v - median)] += c; });
  return { median, sigma: Math.max(1, 1.4826 * quantile(deviations, 0.5)) };
}

/** Spots that clear both the frame's own noise floor and the threshold
 *  floor (% of full scale); `faint` is the brightest blob that clears only
 *  the noise floor. */
export function analyzeFrame(raster: DynamicsRaster, thresholdPct: number): FrameAnalysis {
  const noise = noiseFloor(raster);
  const floor = noise.median + NOISE_SIGMAS * noise.sigma;
  const pct = (counts: number) => 100 * counts / raster.max;
  const spots = detectSpots(raster, Math.max(thresholdPct, pct(floor)), MIN_SPOT_PIXELS).slice(0, MAX_SPOTS);
  const faintSpots = spots.length ? [] : detectSpots(raster, pct(floor), MIN_SPOT_PIXELS);
  const faint = faintSpots.reduce<Spot | null>((a, b) => !a || b.peak > a.peak ? b : a, null);
  let brightest = 0;
  for (const value of raster.pixels) if (value > brightest) brightest = value;
  const lit = spread(raster, thresholdPct);
  const base = { spots, brightest, faint: faint && { x: faint.x, y: faint.y }, noise };
  return lit.spread ? { ...base, spread: { ...lit.spread } } : { ...base, spread: null, spreadInvalid: lit.invalid };
}

