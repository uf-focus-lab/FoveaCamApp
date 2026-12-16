// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

import type { CheckerPoint, CheckerTrajectory } from "@lib/checker-decoder.js";
import { intensityAt, type CheckerImage } from "@lib/checker-detail.js";

export type CheckerBandSpot = CheckerPoint & {
  row: number;
  column: number;
  peak: number;
  radiusX: number;
  radiusY: number;
};

export type CheckerBands = {
  spots: CheckerBandSpot[];
  row: CheckerPoint;
  column: CheckerPoint;
  bounds: { left: number; right: number; probe: number };
};

type Peak = { at: number; prominence: number; width: number; level: number };
type Band = { index: number; points: { u: number; v: number; width: number; peak: number }[]; repeat: number };
type Probe = { u: number; peaks: Peak[]; profile: Float32Array };
type Seed = { probe: number; repeat: number; peaks: Peak[]; score: number };

const PROBE_STEP = 24;
const PROBE_RADIUS = 12;
const MIN_BANDS = 5;
const MAX_BANDS = 112;
const MIN_ROW_REPEAT = 14;
const MAX_ROW_REPEAT = 144;
const MAX_SEEDS = 7;
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const norm = ({ x, y }: CheckerPoint) => {
  const length = Math.hypot(x, y);
  return { x: x / length, y: y / length };
};
const dot = (a: CheckerPoint, b: CheckerPoint) => a.x * b.x + a.y * b.y;

function projectedRaster(image: CheckerImage, trajectory?: CheckerTrajectory) {
  const scan = norm(trajectory?.scanAxis ?? { x: 0, y: 1 });
  const normalSign = trajectory?.stripAxis && dot(trajectory.stripAxis, { x: scan.y, y: -scan.x }) < 0 ? -1 : 1;
  const across = { x: normalSign * scan.y, y: -normalSign * scan.x };
  if (!Number.isFinite(scan.x) || (trajectory?.stripAxis &&
      Math.abs(dot(scan, norm(trajectory.stripAxis))) > 0.8)) return;
  const { width, height } = image;
  const corners = [{ x: 0, y: 0 }, { x: width - 1, y: 0 }, { x: 0, y: height - 1 }, { x: width - 1, y: height - 1 }];
  const floorU = Math.floor(Math.min(...corners.map(p => dot(p, across))));
  const floorV = Math.floor(Math.min(...corners.map(p => dot(p, scan))));
  const sizeU = Math.ceil(Math.max(...corners.map(p => dot(p, across)))) - floorU + 1;
  const sizeV = Math.ceil(Math.max(...corners.map(p => dot(p, scan)))) - floorV + 1;
  const point = (u: number, v: number) => ({
    x: (u + floorU) * across.x + (v + floorV) * scan.x,
    y: (u + floorU) * across.y + (v + floorV) * scan.y,
  });
  const contains = ({ x, y }: CheckerPoint) => x >= 0 && x <= width - 1 && y >= 0 && y <= height - 1;
  const intensity = image.channels === 1
    ? (index: number) => image.data[index]
    : (index: number) => intensityAt(image, index);
  // Small projected windows use original source values. Combining them into a
  // rotated/resampled image would bias the subsequent optical measurements.
  const sample = (u: number, v: number) => {
    const x = Math.round((u + floorU) * across.x + (v + floorV) * scan.x);
    const y = Math.round((u + floorU) * across.y + (v + floorV) * scan.y);
    return x >= 0 && x < width && y >= 0 && y < height ? intensity(y * width + x) : -1;
  };
  const scanLine = (u: number, first: number, target: Float32Array) => {
    if (scan.x === 0) {
      const x = Math.round((u + floorU) * across.x);
      if (x < 0 || x >= width) { target.fill(-1); return; }
      const start = (first + floorV) * scan.y;
      for (let i = 0; i < target.length; i++) {
        const y = start + i * scan.y;
        target[i] = y >= 0 && y < height ? intensity(y * width + x) : -1;
      }
      return;
    }
    for (let i = 0; i < target.length; i++) target[i] = sample(u, first + i);
  };
  return { sizeU, sizeV, point, contains, sample, scanLine, across, scan };
}

type Raster = NonNullable<ReturnType<typeof projectedRaster>>;

/** Locate a maximum only when both sides cross its local half-prominence.
 * In particular, a clipped plateau is localized by its observed edges. */
function resolvePeak(profile: Float32Array, at: number, radius: number, minProminence: number): Peak | undefined {
  const left = Math.max(0, at - radius), right = Math.min(profile.length - 1, at + radius);
  let lowerLeft = profile[at], lowerRight = profile[at];
  for (let i = left; i < at; i++) if (profile[i] >= 0) lowerLeft = Math.min(lowerLeft, profile[i]);
  for (let i = at + 1; i <= right; i++) if (profile[i] >= 0) lowerRight = Math.min(lowerRight, profile[i]);
  const prominence = profile[at] - Math.max(lowerLeft, lowerRight);
  if (prominence < minProminence) return;
  const half = profile[at] - prominence * 0.5;
  let lo = at, hi = at;
  while (lo > left && profile[lo] > half) lo--;
  while (hi < right && profile[hi] > half) hi++;
  if (profile[lo] < 0 || profile[hi] < 0 || profile[lo] >= half || profile[hi] >= half) return;
  const start = lo + (half - profile[lo]) / (profile[lo + 1] - profile[lo]);
  const end = hi - (half - profile[hi]) / (profile[hi - 1] - profile[hi]);
  return { at: (start + end) / 2, prominence, width: end - start, level: profile[at] };
}

function findPeaks(profile: Float32Array, radius: number, minProminence: number, suppress: number): Peak[] {
  const peaks: Peak[] = [];
  for (let i = 1; i < profile.length - 1; i++) {
    if (profile[i] <= profile[i - 1] || profile[i] < profile[i + 1]) continue;
    if (suppress > 1) {
      let highest = profile[i];
      for (let d = Math.max(0, i - suppress); d <= Math.min(profile.length - 1, i + suppress); d++) {
        highest = Math.max(highest, profile[d]);
      }
      if (highest > profile[i]) continue;
    }
    const peak = resolvePeak(profile, i, radius, minProminence);
    if (!peak) continue;
    const previous = peaks.at(-1);
    if (!previous || peak.at - previous.at >= suppress) peaks.push(peak);
    else if (peak.prominence > previous.prominence) peaks[peaks.length - 1] = peak;
  }
  return peaks.sort((a, b) => a.at - b.at);
}

function smooth(profile: Float32Array, weight: number, filtered = new Float32Array(profile.length)): Float32Array {
  filtered.set(profile);
  for (let i = 1; i < profile.length - 1; i++) {
    if (Math.min(profile[i], profile[i - 1], profile[i + 1]) >= 0) {
      filtered[i] = profile[i] * (1 - 2 * weight) + weight * (profile[i - 1] + profile[i + 1]);
    }
  }
  return filtered;
}

function scanProbe(raster: Raster, u: number): Probe {
  const profile = new Float32Array(raster.sizeV).fill(-1);
  for (let v = 0; v < profile.length; v++) {
    let total = 0, count = 0;
    for (let d = -PROBE_RADIUS; d <= PROBE_RADIUS; d += 2) {
      const q = raster.sample(u + d, v);
      if (q >= 0) { total += q; count++; }
    }
    if (count >= PROBE_RADIUS / 2) profile[v] = total / count;
  }
  const filtered = smooth(profile, .25);
  return { u, profile: filtered, peaks: findPeaks(filtered, 55, 3.5, 5).filter(p => p.prominence >= .36 * p.level) };
}

/** A short run inside an otherwise bright continuous stripe can match a
 * plausible but wrong period. Require it to explain most of that scan trace. */
function coversIlluminatedTrace(seed: Seed, profile: Float32Array): boolean {
  const background = median(seed.peaks.map(p => p.level - p.prominence));
  const threshold = Math.max(6, background, median(seed.peaks.map(p => p.level)) * .22);
  const first = seed.peaks[0].at - seed.repeat * .55;
  const last = seed.peaks[seed.peaks.length - 1].at + seed.repeat * .55;
  let inside = 0, outside = 0;
  for (let i = 0; i < profile.length; i++) {
    const signal = Math.max(0, profile[i] - threshold);
    if (i >= first && i <= last) inside += signal;
    else outside += signal;
  }
  return inside >= .72 * (inside + outside);
}

function nearest(peaks: Peak[], at: number, tolerance: number, start = 0): number {
  let lo = start, hi = peaks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (peaks[mid].at < at) lo = mid + 1;
    else hi = mid;
  }
  let k = lo;
  if (lo > start && (lo === peaks.length || at - peaks[lo - 1].at < peaks[lo].at - at)) k--;
  return k < peaks.length && Math.abs(peaks[k].at - at) <= tolerance ? k : -1;
}

function bandSeeds(probes: Probe[]): Seed[] {
  const seeds: Seed[] = [];
  for (let probe = 0; probe < probes.length; probe++) {
    const { peaks } = probes[probe];
    let best: Seed | undefined;
    for (let i = 0; i + MIN_BANDS <= peaks.length; i++) {
      const first = peaks[i];
      for (let j = i + 1; j < peaks.length; j++) {
        const repeat = peaks[j].at - first.at;
        if (repeat < MIN_ROW_REPEAT) continue;
        if (repeat > MAX_ROW_REPEAT) break;
        const chain = [first, peaks[j]];
        let k = j, step = repeat;
        while (chain.length < MAX_BANDS) {
          const match = nearest(peaks, peaks[k].at + step, Math.max(3, step * .17), k + 1);
          if (match < 0) break;
          step = step * .8 + (peaks[match].at - peaks[k].at) * .2;
          k = match;
          chain.push(peaks[k]);
        }
        if (chain.length < MIN_BANDS) continue;
        const spacing = median(chain.slice(1).map((p, t) => p.at - chain[t].at));
        if (median(chain.map(p => p.width)) > spacing * .79) continue;
        const contrast = chain.map(p => p.prominence).sort((a, b) => a - b);
        const score = Math.sqrt(chain.length) * Math.sqrt(contrast[Math.floor(chain.length / 4)] * contrast[Math.floor(chain.length / 2)]);
        const candidate = { probe, repeat: spacing, peaks: chain, score };
        if ((!best || score > best.score) && coversIlluminatedTrace(candidate, probes[probe].profile)) best = candidate;
      }
    }
    if (best) seeds.push(best);
  }
  return seeds.sort((a, b) => b.score - a.score);
}

function bandRidge(probes: Probe[], pivot: number, peak: Peak, repeat: number) {
  const track = (direction: number) => {
    const path: { u: number; peak: Peak }[] = [];
    let current = peak;
    let slope = 0;
    for (let i = pivot + direction; i >= 0 && i < probes.length; i += direction) {
      const probe = probes[i];
      const index = nearest(probe.peaks, current.at + slope, Math.min(8, .22 * repeat));
      if (index < 0) break;
      const candidate = probe.peaks[index];
      if (candidate.width > .84 * repeat || candidate.prominence < Math.max(3.5, peak.prominence * .16)) break;
      slope = .6 * slope + .4 * (candidate.at - current.at);
      path.push({ u: probe.u, peak: candidate });
      current = candidate;
    }
    return path;
  };
  return [...track(-1).reverse(), { u: probes[pivot].u, peak }, ...track(1)];
}

/** The selected transverse extrema must form one consecutive comb. Gradually
 * changing spacing is allowed. No center is filled in from ideal positions. */
function transverseComb(profile: Float32Array, peakFloor: number): { peaks: Peak[]; repeat: number } | undefined {
  const peaks = findPeaks(smooth(profile, .12), 5, peakFloor, 2);
  let best: { peaks: Peak[]; repeat: number; score: number } | undefined;
  for (let i = 0; i + 8 <= peaks.length; i++) {
    const begin = peaks[i];
    for (let j = i + 1; j < peaks.length; j++) {
      const initial = peaks[j].at - begin.at;
      if (initial < 4.5) continue;
      if (initial > 25) break;
      let repeat = initial;
      const chain = [begin, peaks[j]];
      let index = j;
      let missed = 0;
      while (index + 1 < peaks.length) {
        const tolerance = Math.max(.95, repeat * .24);
        let next = nearest(peaks, peaks[index].at + repeat, tolerance, index + 1);
        let spacing = 1;
        if (next < 0 && missed < 1 + chain.length * .17) {
          next = nearest(peaks, peaks[index].at + 2 * repeat, tolerance, index + 1);
          if (next >= 0) { missed++; spacing = 2; }
        }
        if (next < 0) break;
        repeat = .85 * repeat + .15 * (peaks[next].at - peaks[index].at) / spacing;
        index = next;
        chain.push(peaks[index]);
      }
      if (chain.length < 8) continue;
      const prominence = median(chain.map(p => p.prominence));
      const score = (chain.length - missed) * Math.sqrt(prominence);
      if (!best || score > best.score) best = { peaks: chain, repeat, score };
    }
  }
  return best;
}

function measureBand(raster: Raster, probes: Probe[], seed: Seed, peak: Peak, index: number): Band | undefined {
  if (peak.width > .79 * seed.repeat) return;
  const ridge = bandRidge(probes, seed.probe, peak, seed.repeat);
  if (ridge.length < 3) return;
  const low = Math.max(0, ridge[0].u - PROBE_RADIUS);
  const high = Math.min(raster.sizeU - 1, ridge[ridge.length - 1].u + PROBE_RADIUS);
  const profile = new Float32Array(high - low + 1).fill(-1);
  const higher = new Float32Array(profile.length).fill(-1);
  const centers = new Float32Array(profile.length);
  let cursor = 0;
  for (let u = low; u <= high; u++) {
    while (cursor + 2 < ridge.length && u > ridge[cursor + 1].u) cursor++;
    const left = ridge[cursor], right = ridge[cursor + 1];
    const alpha = (u - left.u) / (right.u - left.u);
    const v = left.peak.at + alpha * (right.peak.at - left.peak.at);
    const halfBand = Math.min(12, Math.max(1, Math.round(.24 * (left.peak.width + right.peak.width))));
    let sum = 0, peak = 0, count = 0;
    for (let offset = -halfBand; offset <= halfBand; offset++) {
      const q = raster.sample(u, v + offset);
      if (q >= 0) { sum += q; peak = Math.max(q, peak); count++; }
    }
    if (count < halfBand + 1) continue;
    profile[u - low] = sum / count;
    higher[u - low] = peak;
    centers[u - low] = v;
  }
  const comb = transverseComb(profile, Math.max(1.25, peak.prominence * .017));
  if (!comb) return;
  const points = [];
  const radius = Math.min(60, Math.max(6, Math.round(.47 * seed.repeat)));
  const scanProfile = new Float32Array(2 * radius + 1);
  const filtered = new Float32Array(scanProfile.length);
  for (const across of comb.peaks) {
    const u = low + across.at;
    const center = Math.round(centers[Math.round(across.at)]);
    raster.scanLine(u, center - radius, scanProfile);
    smooth(scanProfile, .25, filtered);
    let top = -1, at = radius;
    const nearby = Math.min(radius - 2, Math.max(3, Math.ceil(peak.width * .36)));
    for (let i = radius - nearby; i <= radius + nearby; i++) {
      if (filtered[i] > top) { top = filtered[i]; at = i; }
    }
    const along = resolvePeak(filtered, at, radius - nearby, Math.max(4, peak.prominence * .21));
    if (!along || along.prominence < .37 * along.level || along.width > seed.repeat * .76 ||
        Math.abs(along.at - radius) > seed.repeat * .15) continue;
    points.push({ u, v: center + along.at - radius, width: along.width, peak: higher[Math.round(across.at)] });
  }
  if (points.length < 8 || points.length < .56 * comb.peaks.length) return;
  return { index, points, repeat: comb.repeat };
}

const first = (band: Band) => band.points[0];
const last = (band: Band) => band.points[band.points.length - 1];

function phaseOffsets(a: Band, b: Band, shift: number, repeat: number) {
  let cursor = 0;
  const errors = [];
  for (const { u } of a.points) {
    const expect = u + shift;
    if (expect < first(b).u + repeat || expect > last(b).u - repeat) continue;
    while (cursor + 1 < b.points.length && Math.abs(b.points[cursor + 1].u - expect) < Math.abs(b.points[cursor].u - expect)) cursor++;
    errors.push(b.points[cursor].u - expect);
  }
  return errors;
}

function indexBands(bands: Band[], raster: Raster, seed: Seed, probe: number, trajectory?: CheckerTrajectory): CheckerBands | undefined {
  if (bands.length < MIN_BANDS) return;
  const repeat = median(bands.map(b => b.repeat));
  bands = bands.filter(b => Math.abs(b.repeat - repeat) <= .16 * repeat);
  const pairs = [];
  const sameParity = [];
  const shear = [];
  for (let i = 1; i < bands.length; i++) {
    if (bands[i].index - bands[i - 1].index === 1) pairs.push([bands[i - 1], bands[i]] as const);
    if (i < 2 || bands[i].index - bands[i - 2].index !== 2) continue;
    const a = bands[i - 2], b = bands[i];
    sameParity.push([a, b] as const);
    shear.push(((first(b).u - first(a).u) + (last(b).u - last(a).u)) / 4);
  }
  if (pairs.length < MIN_BANDS - 1 || shear.length < MIN_BANDS - 2) return;
  const shift = median(shear);
  // Estimate scan-direction shear from same-parity rows before testing the
  // independent half-pitch displacement on adjacent, opposite-parity bands.
  if (Math.abs(shift) > seed.repeat * .29 || median(shear.map(value => Math.abs(value - shift))) > repeat * .85) return;
  const measuredShear = new Map<number, number>();
  for (const [a, b] of sameParity) {
    const offsets = phaseOffsets(a, b, shift * 2, repeat);
    if (offsets.length < 6) continue;
    const middle = median(offsets);
    if (Math.abs(middle) > repeat * .46 || median(offsets.map(value => Math.abs(value - middle))) > repeat * .13) continue;
    measuredShear.set(a.index, shift + middle / 2);
  }
  if (measuredShear.size < Math.max(MIN_BANDS - 2, .63 * sameParity.length)) return;
  const localShift = (row: number) => {
    const left = measuredShear.get(row - 1);
    const right = measuredShear.get(row);
    return left !== undefined && right !== undefined ? (left + right) / 2 : left ?? right ?? shift;
  };
  const matched = pairs.filter(([a, b]) => {
    const offsets = phaseOffsets(a, b, localShift(a.index), repeat);
    return offsets.length >= 6 && median(offsets.map(Math.abs)) >= repeat * .29;
  });
  if (matched.length < Math.max(MIN_BANDS - 1, .77 * pairs.length)) return;
  const supported = new Set(matched.flat());
  const spots: CheckerBandSpot[] = [];
  let minColumn = Infinity, maxColumn = -Infinity;
  const base = first(bands[0]).u;
  let projected = base;
  let lastRow = bands[0].index;
  for (const band of bands) {
    if (!supported.has(band)) continue;
    const row = band.index;
    for (; lastRow < row; lastRow++) projected += localShift(lastRow);
    const parity = row & 1;
    const offset = Math.round((first(band).u - projected) / repeat - parity * .5);
    let before = first(band).u - band.repeat;
    let index = -1;
    for (const p of band.points) {
      const gap = Math.max(1, Math.round((p.u - before) / band.repeat));
      index += gap;
      before = p.u;
      const center = raster.point(p.u, p.v);
      if (!raster.contains(center)) continue;
      const column = 2 * (offset + index) + parity;
      minColumn = Math.min(minColumn, column);
      maxColumn = Math.max(maxColumn, column);
      const cross = band.repeat * .42;
      const along = p.width * .75;
      spots.push({ ...center, row, column, peak: p.peak,
        radiusX: Math.ceil(Math.abs(raster.across.x) * cross + Math.abs(raster.scan.x) * along),
        radiusY: Math.ceil(Math.abs(raster.across.y) * cross + Math.abs(raster.scan.y) * along) });
    }
  }
  if (!spots.length || (trajectory?.rows && Math.max(...spots.map(p => p.row)) >= trajectory.rows) ||
      (trajectory?.columns && maxColumn - minColumn >= trajectory.columns)) return;
  const minRow = Math.min(...spots.map(p => p.row));
  for (const point of spots) { point.row -= minRow; point.column -= minColumn; }
  const row = { x: raster.scan.x * seed.repeat + raster.across.x * shift,
    y: raster.scan.y * seed.repeat + raster.across.y * shift };
  const ridgeTilt = median(bands.map(b => (last(b).v - first(b).v) / (last(b).u - first(b).u)));
  const column = { x: (raster.across.x + raster.scan.x * ridgeTilt) * repeat / 2,
    y: (raster.across.y + raster.scan.y * ridgeTilt) * repeat / 2 };
  return { spots, row, column, bounds: {
    left: Math.min(...bands.map(b => first(b).u)), right: Math.max(...bands.map(b => last(b).u)), probe,
  } };
}

/** Acquire dense bands that merge at the global connected-component threshold. */
export function findCheckerBands(image: CheckerImage, trajectory?: CheckerTrajectory, bounds?: CheckerBands["bounds"]): CheckerBands | undefined {
  const raster = projectedRaster(image, trajectory);
  if (!raster || raster.sizeU * raster.sizeV > 8_000_000) return;
  const probes: Probe[] = [];
  const pad = PROBE_STEP * 2;
  for (let u = PROBE_RADIUS; u < raster.sizeU - PROBE_RADIUS; u += PROBE_STEP) {
    if (!bounds || (u >= bounds.left - pad && u <= bounds.right + pad)) probes.push(scanProbe(raster, u));
  }
  const attempted: Seed[] = [];
  let best: CheckerBands | undefined;
  const seeds = bandSeeds(probes);
  if (bounds) {
    const previousProbe = seeds.findIndex(seed => probes[seed.probe].u === bounds.probe);
    if (previousProbe > 0) seeds.unshift(...seeds.splice(previousProbe, 1));
  }
  for (const seed of seeds) {
    if (attempted.some(old => Math.abs(old.probe - seed.probe) <= 1 && Math.abs(old.repeat - seed.repeat) < seed.repeat * .1)) continue;
    attempted.push(seed);
    const contrast = median(seed.peaks.map(p => p.prominence));
    const bands = seed.peaks.flatMap((peak, i) => {
      if (peak.prominence < contrast * .29) return [];
      const band = measureBand(raster, probes, seed, peak, i);
      return band ? [band] : [];
    });
    const fit = indexBands(bands, raster, seed, probes[seed.probe].u, trajectory);
    if (fit) {
      if (bounds || bands.length >= seed.peaks.length * .9) return fit;
      if (!best || fit.spots.length > best.spots.length) best = fit;
    }
    if (attempted.length >= MAX_SEEDS) break;
  }
  return best;
}
