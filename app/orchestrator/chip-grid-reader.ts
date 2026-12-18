import { prepareAdaptiveSweep } from "@lib/chip-grid-adaptive";
import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import { uprightSweep, normalizeSweep, sampleSweep, sweepGuard, type SweepCarrier } from "@lib/chip-grid-sweep";
import { compactStripClock } from "@lib/chip-grid-compact";
import { cameraOrientedGrid, measureCameraGrid } from "@lib/chip-grid-orientation";
import Regression from 'core/Regression';
import * as nativeVision from "core/Vision";
import { chipCellHasConfidence, prepareObservedChipCells, type ChipGridReadout, type ChipGridRow } from '@lib/chip-grid';
import {
  denseClockLevels, denseTransverseClock, normalizeDenseProfile, opposingTransitionClock,
  type DenseLevels, type LongitudinalClock,
} from "@lib/chip-grid-field-clock";
import { chipGridSourceCellFootprint, polygonArea, clipChipGridFootprint } from '@lib/chip-grid-geometry';
import type { RingImage } from './ring-kernel';
import { reducePixelRaster, type RasterRange } from "./pixel-raster.js";
import { createAlternatingReader, type AlternatingStamp } from "@lib/chip-grid-alternating";

const { maxChannelRaster, linearRasterEvidence: scanRaster, sampleLinearRidge: sampleRidge } = nativeVision;

const MAX_RASTER_SIDE = 2048;
const BRIGHT_POINT_LIMIT = 262144;
const GUARD_STEP = 4;
type PixelRaster = { pixels: Uint8Array; low: number; high: number; w: number; h: number; scale: number };
export type LinearGridAxis = { x: number; y: number };
type RidgeSamples = {
  indices: Int32Array;
  interpolation?: { next: Int32Array; fraction: Float64Array };
};
type PreparedRow = RidgeSamples & { row: ChipGridRow; fit: (profile: Float64Array) => ChipGridRow };
type PrepareLayout = (grid: ChipGridReadout, rows: PreparedRow[], first: number, last: number, calibration?: "dense" | "glare" | "sweep") => void;
type PointScratch = { pointX: Uint16Array; pointY: Uint16Array; pointWeight: Float64Array };
type FitScratch = { points?: PointScratch; ridgeXY?: Float64Array; sweep?: SweepCarrier };
type LinearTrace = {
  profile: Float64Array;
  valid: Uint8Array;
  path: { x: number; y: number }[];
  sigma: number;
  clipped: boolean;
  ridge: Float64Array;
  offset: number;
  samples?: RidgeSamples;
};

function readRaster(img: RingImage, scratch?: Uint8Array): PixelRaster {
  const floor = img.contrastFloor ?? 0;
  const scale = Math.max(1, Math.max(img.width, img.height) / MAX_RASTER_SIDE);
  const w = Math.floor(img.width / scale), h = Math.floor(img.height / scale);
  let pixels: Uint8Array;
  let low = 255, high = 0;
  if (scale === 1 && img.channels === 1 && floor === 0) {
    pixels = img.data;
    if (img.range) return { pixels, ...img.range, w, h, scale };
    for (let i = 0; i < w * h; i++) {
      const v = pixels[i];
      if (v < low) low = v;
      if (v > high) high = v;
    }
  } else {
    pixels = scratch?.length === w * h ? scratch : new Uint8Array(w * h);
    const data = img.data, channels = img.channels;
    if (typeof maxChannelRaster === 'function' && scale === 1 &&
        (channels === 3 || channels === 4) && pixels.length && data.length >= pixels.length * channels) {
      const range = maxChannelRaster(data, channels, pixels, floor);
      return { pixels, low: range.low, high: range.high, w, h, scale };
    }
    if (scale === 1 && channels >= 3) {
      for (let i = 0, p = 0; i < pixels.length; i++, p += channels) {
        const v = Math.max(0, Math.max(data[p], data[p + 1], data[p + 2]) - floor);
        pixels[i] = v;
        if (v < low) low = v;
        if (v > high) high = v;
      }
    } else {
      for (let y = 0; y < h; y++) {
        const row = Math.floor(y * scale) * img.width * channels;
        for (let x = 0; x < w; x++) {
          const p = row + Math.floor(x * scale) * channels;
          const raw = channels >= 3 ? Math.max(data[p], data[p + 1], data[p + 2]) : data[p];
          const v = Math.max(0, raw - floor);
          pixels[y * w + x] = v;
          if (v < low) low = v;
          if (v > high) high = v;
        }
      }
    }
  }
  return { pixels, low, high, w, h, scale };
}

function makeLayoutGuard(reference: PixelRaster, traceRows: ChipGridRow[], axis: LinearGridAxis) {
  const { w, h, low, high, pixels, scale } = reference;
  const columns = Math.ceil(w / GUARD_STEP), rows = Math.ceil(h / GUARD_STEP);
  const samples = new Uint8Array(columns * rows);
  const indices = new Int32Array(samples.length);
  const tilesPerRow = Math.ceil(columns / 16);
  const tiles = new Uint32Array(tilesPerRow * Math.ceil(rows / 16));
  const difference = new Uint32Array(tiles.length);
  const threshold = low + (high - low) * .4;
  for (let r = 0, i = 0; r < rows; r++) {
    // Stagger both axes so narrow horizontal or vertical traces do not
    // consistently fall between reference samples.
    for (let c = 0, x = r % GUARD_STEP; c < columns; c++, x += GUARD_STEP, i++) {
      const y = r * GUARD_STEP + c % GUARD_STEP;
      indices[i] = x < w && y < h ? y * w + x : -1;
      if (indices[i] >= 0 && pixels[indices[i]] > threshold) {
        samples[i] = 1;
        tiles[(r >> 4) * tilesPerRow + (c >> 4)]++;
      }
    }
  }
  let coverage: Uint8Array | undefined;
  let allowedOutside = 0;
  return (current: PixelRaster): "same" | "verify-clock" | "changed" => {
    if (current.high - current.low < 18) return "changed";
    const level = current.low + (current.high - current.low) * .4;
    difference.fill(0);
    let changed = 0, union = 0;
    for (let r = 0, i = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++, i++) {
        const on = indices[i] >= 0 && current.pixels[indices[i]] > level ? 1 : 0;
        union += on | samples[i];
        if (on !== samples[i]) {
          changed++;
          difference[(r >> 4) * tilesPerRow + (c >> 4)]++;
        }
      }
    }
    if (union < 6) return "changed";
    const localChange = difference.some((count, t) => count > Math.max(12, .65 * tiles[t]));
    if (changed <= .24 * union && !localChange) return "same";

    // Large payload changes can light many different cells on the same
    // ridges. In that case check transverse coverage and the shared clock
    // separately, ignoring the identity of the lit cells.
    if (!coverage) {
      coverage = new Uint8Array(samples.length);
      for (const trace of traceRows) {
        const radius = Math.ceil(3 * trace.sampling!.sigma + 2);
        for (const point of trace.path!) {
          for (let d = -radius; d <= radius; d += 2) {
            const r = Math.floor((point.y / scale + d * axis.x) / GUARD_STEP);
            const c = Math.floor((point.x / scale - d * axis.y) / GUARD_STEP);
            if (r >= 0 && r < rows && c >= 0 && c < columns) coverage[r * columns + c] = 1;
          }
        }
      }
      let bright = 0, outside = 0;
      for (let i = 0; i < samples.length; i++) {
        if (!samples[i]) continue;
        bright++;
        if (!coverage[i]) outside++;
      }
      allowedOutside = Math.min(.16, outside / Math.max(1, bright) + .04);
    }
    let bright = 0, outside = 0;
    for (let i = 0; i < indices.length; i++) {
      if (indices[i] < 0 || current.pixels[indices[i]] <= level) continue;
      bright++;
      if (!coverage[i]) outside++;
    }
    return bright >= 6 && outside <= allowedOutside * bright ? "verify-clock" : "changed";
  };
}

type PreparedLayout = {
  w: number;
  h: number;
  channels: number;
  read: (raster: PixelRaster) => ChipGridReadout | undefined;
};

function clockSupport(profile: Float64Array, indices: Int32Array, row: ChipGridRow, scale: number) {
  const { boundaries, sigma } = row.sampling!;
  const tolerance = Math.min(row.minChipPx / (4 * scale), Math.max(2, 2 * sigma));
  let edge = 0, matched = 0, transitions = 0;
  let bright = profile[0] > .5;
  for (let i = 1; i < profile.length; i++) {
    const next = bright ? profile[i] >= .4 : profile[i] > .6;
    if (next !== bright && indices[i] >= 0 && indices[i - 1] >= 0) {
      const at = i - 1 + (.5 - profile[i - 1]) / (profile[i] - profile[i - 1]);
      while (edge + 1 < boundaries.length && boundaries[edge + 1] <= at) edge++;
      const distance = Math.min(Math.abs(at - boundaries[edge]), (boundaries[edge + 1] ?? Infinity) - at);
      transitions++;
      if (distance <= tolerance) matched++;
    }
    bright = next;
  }
  return { matched, transitions };
}

/** One context per stream and target slot. The caller drops it on source or
 * optical-profile revision. Cached geometry is anchored to a full detection. */
export function createLinearGridReader(algorithm: LinearDecoderAlgorithm = "adaptive") {
  let layout: PreparedLayout | undefined;
  let scratch: Uint8Array | undefined;
  const fitScratch: FitScratch = {};
  const alternating = createAlternatingReader();
  return {
    // Raw exposure input. Mirror the ordered worker's max-channel ingress for offline RGBA.
    readAlternating(img: RingImage, stamp: AlternatingStamp): ChipGridReadout {
      const { width, height, channels, data } = img;
      if (channels === 1) return alternating(data, width, height, stamp, img.range?.high);
      if (scratch?.length !== width * height) scratch = new Uint8Array(width * height);
      const range = reducePixelRaster(data, channels, scratch);
      return alternating(scratch, width, height, stamp, range.high);
    },
    read(img: RingImage, axis?: LinearGridAxis): ChipGridReadout {
      const raster = readRaster(img, scratch);
      scratch = raster.pixels === img.data ? undefined : raster.pixels;
      if (layout && layout.w === img.width && layout.h === img.height && layout.channels === img.channels) {
        const reused = layout.read(raster);
        if (reused) return reused;
      } else fitScratch.sweep = undefined;
      layout = undefined;
      return detectLinearGrid(img, raster, axis, (grid, prepared, first, last, calibration) => {
        const sampleScale = raster.scale;
        const rows = prepared.filter(({ row }) => row.visibleFractions?.some(v => v > 0));
        const stable = calibration === "sweep" && sweepGuard(raster, grid.geometry!.transverseSpacing! / sampleScale,
          grid.geometry!.origin!.x / sampleScale, rows.length * grid.geometry!.transverseSpacing! / sampleScale);
        const validate = makeLayoutGuard(raster, grid.traceRows!, grid.geometry!.axis!);
        const profile = new Float64Array(rows[0].indices.length);
        const denseProfiles = calibration ? rows.map(() => new Float64Array(profile.length)) : undefined;
        layout = {
          w: img.width, h: img.height, channels: img.channels,
          read(current) {
            if (stable && !stable(current)) return undefined;
            const validation = validate(current);
            if (validation === "changed") return undefined;
            const { pixels, low, high } = current;
            const span = high - low;
            let matched = 0, transitions = 0, supportingRows = 0;
            const sample = (values: Float64Array, { indices, interpolation }: RidgeSamples) => {
              if (calibration === "sweep") return sampleSweep(current, indices, grid.geometry!.transverseSpacing! / sampleScale, values);
              if (interpolation) {
                const { next, fraction } = interpolation;
                for (let i = 0; i < indices.length; i++) {
                  const index = indices[i];
                  values[i] = index < 0 ? 0 :
                    (pixels[index] * (1 - fraction[i]) + pixels[next[i]] * fraction[i] - low) / span;
                }
              } else {
                for (let i = 0; i < indices.length; i++) values[i] = indices[i] < 0 ? 0 : (pixels[indices[i]] - low) / span;
              }
            };
            if (denseProfiles) for (let i = 0; i < rows.length; i++) sample(denseProfiles[i], rows[i]);
            if (calibration === "sweep" && !normalizeSweep(denseProfiles!)) return undefined;
            const levels = denseProfiles && calibration !== "sweep" && denseClockLevels(denseProfiles, calibration === "glare");
            const fitted = rows.map((prepared, index) => {
              const { row, indices, fit } = prepared;
              if (levels) normalizeDenseProfile(denseProfiles![index], levels, profile);
              else if (denseProfiles) profile.set(denseProfiles[index]);
              else sample(profile, prepared);
              if (validation === "verify-clock") {
                const support = clockSupport(profile, indices, row, sampleScale);
                matched += support.matched;
                transitions += support.transitions;
                if (support.matched >= 3) supportingRows++;
              }
              const measured = fit(profile);
              return { confidences: measured.confidences.slice(first, last + 1), quality: measured.quality };
            });
            if (validation === "verify-clock" && (supportingRows < 3 || matched < .7 * transitions)) return undefined;
            return measureCameraGrid(grid, fitted);
          },
        };
      }, fitScratch, algorithm, next => { layout = next; });
    },
  };
}

/** Fit a quadratic to the illuminated longitudinal bins. Centering both
 * coordinates keeps the tiny normal equation well-conditioned on clipped ridges. */
function fitRidge(sums: Float64Array, weights: Float64Array, ridge: Float64Array): boolean {
  let count = 0, at = 0, signal = 0, first = sums.length, last = -1;
  for (let i = 0; i < sums.length; i++) {
    if (!weights[i]) continue;
    count++;
    at += i;
    signal += sums[i] / weights[i];
    if (i < first) first = i;
    last = i;
  }
  if (count < 6) return false;

  const center = at / count, gain = 2 / (last - first), mean = signal / count;
  let x2 = 0, x3 = 0, x4 = 0, xy = 0, x2y = 0;
  for (let i = first; i <= last; i++) {
    if (!weights[i]) continue;
    const x = (i - center) * gain;
    const square = x * x, y = sums[i] / weights[i] - mean;
    x2 += square;
    x3 += square * x;
    x4 += square * square;
    xy += x * y;
    x2y += square * y;
  }
  const variance = x4 - x2*x2 / count;
  const determinant = x2*variance - x3*x3;
  if (determinant <= Number.EPSILON) return false;
  const linear = (variance*xy - x3*x2y) / determinant;
  const quadratic = (x2*x2y - x3*xy) / determinant;
  const constant = mean - quadratic*x2 / count;
  for (let i = 0; i < ridge.length; i++) {
    const x = (i - center) * gain;
    ridge[i] = quadratic*x*x + linear*x + constant;
  }
  return true;
}

/** Recover the optical ridges and shared longitudinal lattice in one image. */
export function readLinearGrid(img: RingImage, algorithm: LinearDecoderAlgorithm = "adaptive"): ChipGridReadout {
  return detectLinearGrid(img, readRaster(img), undefined, undefined, {}, algorithm);
}

function linearRasterEvidence(raster: PixelRaster, threshold: number, scratch: FitScratch) {
  const { pixels, w, h } = raster;
  if (typeof scanRaster !== "function" || typeof sampleRidge !== "function")
    throw new Error("Pixels linear decoder requires the current core/Vision addon");
  const capacity = Math.min(w * h, BRIGHT_POINT_LIMIT);
  let points = scratch.points;
  if (!points || points.pointX.length < capacity) {
    points = scratch.points = { pointX: new Uint16Array(capacity), pointY: new Uint16Array(capacity),
      pointWeight: new Float64Array(capacity) };
  }
  const evidence = scanRaster(pixels, w, h, threshold, points.pointX, points.pointY, points.pointWeight);
  return evidence && { ...points, ...evidence };
}

function sampleLinearRidge(raster: PixelRaster, ridge: Float64Array, transform: Float64Array, scratch: FitScratch) {
  const { pixels, w, h } = raster;
  const n = ridge.length;
  const profile = new Float64Array(n), valid = new Uint8Array(n);
  const path = new Array<{ x: number; y: number }>(n);
  let xy = scratch.ridgeXY;
  if (!xy || xy.length < 2 * n) xy = scratch.ridgeXY = new Float64Array(2 * n);
  sampleRidge(pixels, w, h, ridge, transform, profile, valid, xy);
  for (let i = 0; i < n; i++) path[i] = { x: xy[2 * i], y: xy[2 * i + 1] };
  return { profile, valid, path };
}

function extendTransverseTraces(
  measured: LinearTrace[],
  spacing: number,
  extent: [number, number],
  sample: (ridge: Float64Array) => ReturnType<typeof sampleLinearRidge>,
): LinearTrace[] {
  const gaps = measured.slice(1).map((trace, i) => trace.offset - measured[i].offset);
  const slots = gaps.map(gap => Math.max(1, Math.round(gap / spacing)));
  const agrees = (gap: number, count: number) => Math.abs(gap - count * spacing) < .25 * spacing;
  if (spacing <= 3 || gaps.filter((gap, i) => agrees(gap, slots[i])).length <= .8 * gaps.length ||
      (extent[1] - extent[0]) / spacing >= 512) return measured;

  const makeTrace = (ridge: Float64Array, offset: number, sigma: number): LinearTrace =>
    ({ ...sample(ridge), ridge, offset, sigma, clipped: true });
  const traces: LinearTrace[] = [];
  const edge = (trace: LinearTrace, pitch: number, direction: -1 | 1) => {
    const count = Math.max(0, Math.ceil((extent[direction === -1 ? 0 : 1] - trace.offset) / (direction * pitch)));
    for (let i = 1; i <= count; i++) {
      const displacement = direction * i * pitch;
      traces.push(makeTrace(Float64Array.from(trace.ridge, v => v + displacement), trace.offset + displacement, trace.sigma));
    }
  };
  // Anchor each edge to its closest measured interval. A single absolute
  // integer pitch accumulates position error across the width of the camera.
  edge(measured[0], agrees(gaps[0], slots[0]) ? gaps[0] / slots[0] : spacing, -1);
  traces.reverse();
  for (let i = 0; i < measured.length; i++) {
    const left = measured[i], right = measured[i + 1], count = slots[i];
    traces.push(left);
    if (!right || !agrees(gaps[i], count)) continue;
    for (let k = 1; k < count; k++) {
      const part = k / count;
      const interpolated = Float64Array.from(left.ridge, (v, j) => v + part * (right.ridge[j] - v));
      traces.push(makeTrace(interpolated, left.offset + part * gaps[i], left.sigma + part * (right.sigma - left.sigma)));
    }
  }
  const last = gaps.length - 1;
  edge(measured.at(-1)!, agrees(gaps[last], slots[last]) ? gaps[last] / slots[last] : spacing, 1);
  return traces;
}

function detectLinearGrid(
  img: RingImage,
  raster: PixelRaster,
  prior?: LinearGridAxis,
  prepare?: PrepareLayout,
  scratch: FitScratch = {},
  algorithm: LinearDecoderAlgorithm = "adaptive",
  remember?: (layout: PreparedLayout) => void,
): ChipGridReadout {
  const { w, h, scale, low, high } = raster;
  const fail=(reason:string):ChipGridReadout=>({status:'unresolved',reason,rows:[],quality:0,geometry:{kind:'linear',matrixOrientation:'camera',width:img.width,height:img.height,domain:'camera-intersections'}});
  if(high-low<18)return fail('no trace contrast');
  const previous = scratch.sweep;
  scratch.sweep = undefined;
  const sweep = uprightSweep(raster, algorithm === "adaptive", previous);
  if (sweep === "missing-clock") return fail("Visible carrier but insufficient transitions for a shared optical clock.");
  if (sweep) {
    const { origin, pitch, lattice, span, shear } = sweep;
    if (algorithm === "adaptive") {
      const measure = prepareAdaptiveSweep(sweep, raster, img.width, img.height);
      if (measure) {
        if (remember) {
          scratch.sweep = { origin, pitch, span, drift: sweep.drift };
          const stable = sweepGuard(raster, pitch, origin, span);
          remember({ w: img.width, h: img.height, channels: img.channels,
            read: current => current.high-current.low >= 18 && stable(current)
              ? measure(current.pixels) : undefined });
        }
        return measure(raster.pixels);
      }
    }
    const transform = Float64Array.of(0, origin, 0, 0, 1, -1, 0, scale, low, high);
    const traces: LinearTrace[] = [];
    const count = Math.ceil(span / (2 * pitch));
    for (let j = -count; j <= count; j++) {
      const offset = j * pitch;
      const ridge = sweep.ridge(offset);
      const samples = sampleLinearRidge(raster, ridge, transform, scratch);
      const indices = Int32Array.from(samples.path, ({ x }, y) => samples.valid[y] ? y*w + Math.round(x / scale) : -1);
      sampleSweep(raster, indices, pitch, samples.profile);
      traces.push({ ...samples, samples: { indices }, ridge, offset, sigma: Math.min(2, pitch * .18), clipped: true });
    }
    if (normalizeSweep(traces.map(t => t.profile))) {
      const clock = { lattice, phase: (offset: number) => -offset * shear };
      const grid = buildSharedLinearGrid(img, raster, traces, transform, pitch, clock, undefined, prepare, true);
      if (grid) return grid;
    }
  }
  const evidence = linearRasterEvidence(raster, low + (high - low) * .4, scratch);
  if (!evidence) return fail('too little trace evidence');
  const { pointX, pointY, pointWeight, points, cx, cy, gx2, gy2, gxy } = evidence;
  if (Math.hypot(gx2 - gy2, 2 * gxy) < .08 * (gx2 + gy2)) {
    return detectDenseLinearGrid(img, raster, evidence, prepare, scratch) ??
      detectCompactLinearGrid(img, raster, prepare) ?? fail('stroke orientation ambiguous');
  }
  let angle=.5*Math.atan2(2*gxy,gx2-gy2)+Math.PI/2;
  // Refine against narrow transverse ridges; gradient normals have a small
  // endpoint bias. Bounded subsampling keeps this independent of sensor size.
  const initial = angle, stride = Math.max(1, Math.ceil(points / 12000));
  const bins = new Float64Array(2 * Math.ceil(Math.hypot(w, h)) + 3);
  const middle = Math.floor(bins.length / 2);
  const angleStep = Math.PI / 1800;
  const scores = new Map<number, number>();
  let best = -Infinity, bestStep = 0;
  const check = (step: number) => {
    const seen = scores.get(step);
    if (seen !== undefined) return seen;
    const a = initial + step * angleStep, c = Math.cos(a), s = Math.sin(a);
    bins.fill(0);
    for (let j = 0; j < points; j += stride) {
      const i = Math.round(-(pointX[j] - cx)*s + (pointY[j] - cy)*c) + middle;
      bins[i] += pointWeight[j];
    }
    let score = 0;
    for (let i = 0; i < bins.length; i++) score += bins[i] * bins[i];
    scores.set(step, score);
    if (score > best || (score === best && step < bestStep)) {
      best = score;
      bestStep = step;
    }
    return score;
  };
  let usedPrior = false;
  if (prior && Number.isFinite(prior.x) && Number.isFinite(prior.y) && Math.hypot(prior.x, prior.y) > 0) {
    const delta = Math.atan2(prior.y, prior.x) - initial;
    const offset = Math.round((delta - Math.PI * Math.round(delta / Math.PI)) / angleStep);
    if (Math.abs(offset) <= 15) {
      for (let step = offset - 5; step <= offset + 5; step++) check(step);
      // Let wide angular probes veto the prior. An acceptable hint has a
      // supported local maximum and agrees with independently observed edges.
      for (let step = -20; step <= 20; step += 4) check(step);
      usedPrior = Math.abs(bestStep - offset) < 5;
    }
  }
  if (!usedPrior) for (let step = -20; step <= 20; step++) check(step);
  angle = initial + bestStep * angleStep;
  const ux=Math.cos(angle),uy=Math.sin(angle),vx=-uy,vy=ux;
  const extent=Math.ceil(Math.hypot(w,h)), transverse=new Float64Array(2*extent+1);
  const projections = new Float64Array(points);
  let totalSupport = 0;
  for (let i = 0; i < points; i++) {
    const t = (pointX[i] - cx)*vx + (pointY[i] - cy)*vy;
    projections[i] = t;
    transverse[Math.round(t) + extent] += pointWeight[i];
    totalSupport += pointWeight[i];
  }
  const smooth=new Float64Array(transverse.length);
  for(let i=1;i<smooth.length-1;i++)smooth[i]=(transverse[i-1]+2*transverse[i]+transverse[i+1])/4;
  const peak=Math.max(...smooth),centers:number[]=[];
  for(let i=2;i<smooth.length-2;i++)if(smooth[i]>.1*peak&&smooth[i]>=smooth[i-1]&&smooth[i]>smooth[i+1]){
    if(centers.length&&i-centers[centers.length-1]<3){if(smooth[i]>smooth[centers[centers.length-1]])centers[centers.length-1]=i;}else centers.push(i);
  }
  // Merge shoulders of one broad ridge, but preserve narrow, close LEDs
  // when the valley between them supplies actual separation evidence.
  for(let i=1;i<centers.length;){let valley=Infinity;for(let j=centers[i-1];j<=centers[i];j++)valley=Math.min(valley,smooth[j]);
    if(valley>.4*Math.min(smooth[centers[i-1]],smooth[centers[i]])){if(smooth[centers[i]]>smooth[centers[i-1]])centers[i-1]=centers[i];centers.splice(i,1);}else i++;
  }
  if (!centers.length || centers.length > 256) {
    return usedPrior ? detectLinearGrid(img, raster, undefined, prepare, scratch, algorithm, remember) :
      detectDenseLinearGrid(img, raster, evidence, prepare, scratch) ??
        detectCompactLinearGrid(img, raster, prepare) ?? fail('trace separation unresolved');
  }
  let traces: LinearTrace[] = [];
  // The ridge centers sit on integer transverse bins, so their Voronoi
  // boundaries are all half-integers. A table replaces a search per sample.
  const groups = centers.map(() => [] as number[]);
  const nearest = centers.map((center, i) => Math.min(20,
    center - (centers[i - 1] ?? -Infinity), (centers[i + 1] ?? Infinity) - center));
  const bands = nearest.map(distance => Math.min(8, distance * .4));
  const groupAt = new Uint8Array(4 * extent + 1);
  for (let i = 0, g = 0; i < groupAt.length; i++) {
    while (g + 1 < centers.length && i > centers[g] + centers[g + 1]) g++;
    groupAt[i] = g;
  }
  for (let i = 0; i < points; i++) {
    const t = projections[i], g = groupAt[Math.ceil(2 * (t + extent))];
    if (Math.abs(t - (centers[g] - extent)) < bands[g]) groups[g].push(i);
  }
  const spacings=centers.slice(1).map((v,i)=>v-centers[i]).sort((a,b)=>a-b);
  // Sample fitted ridges across the entire camera, including dark margins.
  const corners=[[0,0],[w-1,0],[0,h-1],[w-1,h-1]];
  const projected=corners.map(([x,y])=>(x-cx)*ux+(y-cy)*uy);
  const globalStart=Math.floor(Math.min(...projected)),globalEnd=Math.ceil(Math.max(...projected));
  const transform = Float64Array.of(globalStart, cx, cy, ux, uy, vx, vy, scale, low, high);
  let measuredSupport = 0;
  for (let ci = 0; ci < centers.length; ci++) {
    const distance = nearest[ci], offset = centers[ci] - extent;
    const selected = groups[ci];
    if (selected.length < 16) continue;
    const n = globalEnd - globalStart + 1;
    const sums = new Float64Array(n), weights = new Float64Array(n), ridge = new Float64Array(n);
    const sampleIndices = new Int32Array(selected.length);
    let start = Infinity, end = -Infinity;
    for (let j = 0; j < selected.length; j++) {
      const point = selected[j];
      const u = (pointX[point] - cx)*ux + (pointY[point] - cy)*uy;
      start = Math.min(start, u);
      end = Math.max(end, u);
      const i = Math.max(0, Math.min(n - 1, Math.round(u) - globalStart));
      const v = pointWeight[point];
      sampleIndices[j] = i;
      sums[i] += v * projections[point];
      weights[i] += v;
    }
    if (Math.ceil(end) - Math.floor(start) < 24 || !fitRidge(sums, weights, ridge)) continue;
    let variance = 0, weight = 0;
    for (let j = 0; j < selected.length; j++) {
      const point = selected[j], v = pointWeight[point];
      variance += v * (projections[point] - ridge[sampleIndices[j]]) ** 2;
      weight += v;
    }
    const sigma = Math.max(.6, Math.sqrt(variance / weight));
    if (sigma > distance / 3) continue;
    measuredSupport += weight;
    const samples = sampleLinearRidge(raster, ridge, transform, scratch);
    const clipped=selected.some(p=>pointX[p]<3*sigma||pointY[p]<3*sigma||pointX[p]>=w-1-3*sigma||pointY[p]>=h-1-3*sigma);
    traces.push({...samples,sigma,clipped,ridge,offset});

  }
  const measured = traces;
  if (traces.length >= 3) {
    const transverseCorners = corners.map(([x, y]) => (x - cx) * vx + (y - cy) * vy);
    traces = extendTransverseTraces(traces, spacings[Math.floor(spacings.length / 2)],
      [Math.min(...transverseCorners), Math.max(...transverseCorners)],
      ridge => sampleLinearRidge(raster, ridge, transform, scratch));
  }
  // Ridges that explain little of the observed foreground cannot establish
  // a sparse lattice. Broad lamp shoulders can otherwise fit a coarse clock
  // even when most light lies between those supposed tracks.
  if (measuredSupport >= .35 * totalSupport) {
    const grid = fitSharedLinearClock(img, raster, traces, transform,
      spacings[Math.floor(spacings.length / 2)] ?? 0, prepare, undefined, measured);
    if (grid) return grid;
  }
  // A trace-local clock cannot establish a camera-coordinate matrix. Keep
  // this representation unavailable instead of switching to independent phases
  // or presenting an old frame's fitted geometry as a fresh measurement.
  if (usedPrior) return detectLinearGrid(img, raster, undefined, prepare, scratch, algorithm, remember);
  return detectDenseLinearGrid(img, raster, evidence, prepare, scratch) ??
    detectCompactLinearGrid(img, raster, prepare) ??
    fail('Waiting for a shared camera chip grid; current optical evidence cannot establish a common lattice.');
}

type RasterEvidence = NonNullable<ReturnType<typeof linearRasterEvidence>>;
function detectDenseLinearGrid(
  img: RingImage,
  raster: PixelRaster,
  evidence: RasterEvidence,
  prepare: PrepareLayout | undefined,
  scratch: FitScratch,
): ChipGridReadout | undefined {
  const transverse = denseTransverseClock(raster, evidence);
  if (!transverse) return;
  const { angle, pitch, phase } = transverse.clock;
  const { w, h, scale, low, high } = raster;
  const { cx, cy } = transverse;
  const ux = Math.cos(angle), uy = Math.sin(angle), vx = -uy, vy = ux;
  const corners = [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]];
  const along = corners.map(([x, y]) => (x - cx) * ux + (y - cy) * uy);
  const start = Math.floor(Math.min(...along)), n = Math.ceil(Math.max(...along)) - start + 1;
  const transform = Float64Array.of(start, cx, cy, ux, uy, vx, vy, scale, low, high);
  const traces: LinearTrace[] = [];
  const first = Math.ceil((transverse.lower - phase) / pitch - .5);
  const last = Math.floor((transverse.upper - phase) / pitch - .5);
  if (last - first < 7 || last - first >= 256) return;
  for (let slot = first; slot <= last; slot++) {
    const offset = phase + (slot + .5) * pitch;
    const ridge = new Float64Array(n).fill(offset);
    const { path, profile, valid } = sampleLinearRidge(raster, ridge, transform, scratch);
    // Sample only the supported dense strip. The independent shared-clock
    // check below still requires transitions along these tracks.
    traces.push({ offset, ridge, path, profile, valid, sigma: .8, clipped: true });
  }
  if (transverse.observedAlong) {
    const firstSample = Math.max(0, Math.floor(transverse.observedAlong[0] - start));
    const lastSample = Math.min(n, Math.ceil(transverse.observedAlong[1] - start));
    const levels = denseClockLevels(traces.map(t => t.profile), true);
    const clock = opposingTransitionClock(traces, pitch, firstSample, lastSample, levels);
    if (clock) return buildSharedLinearGrid(img, raster, traces, transform, pitch, clock, levels, prepare);
    return;
  }
  return fitSharedLinearClock(img, raster, traces, transform, pitch, prepare, true);
}

function detectCompactLinearGrid(
  img: RingImage,
  raster: PixelRaster,
  prepare?: PrepareLayout,
): ChipGridReadout | undefined {
  const compact = compactStripClock(raster);
  if (!compact) return;
  const { w, h, scale, low, high, pixels } = raster;
  const { vertical, left, top, width, height, transversePitch, shift, along, shear } = compact;
  const crossCenter = (width - 1) / 2;
  const start = vertical ? -top : -left;
  const n = vertical ? h : w;
  const transform = vertical ? Float64Array.of(start, left + crossCenter, top, 0, 1, -1, 0, scale, low, high) :
    Float64Array.of(start, left, top + crossCenter, 1, 0, 0, 1, scale, low, high);
  const traces: LinearTrace[] = [];
  const first = 1, last = Math.floor(width / transversePitch) - 2;
  for (let slot = first; slot <= last; slot++) {
    const cross = (slot + .5) * transversePitch;
    const indices = new Int32Array(n).fill(-1);
    const next = new Int32Array(n), fraction = new Float64Array(n);
    const profile = new Float64Array(n), valid = new Uint8Array(n), ridge = new Float64Array(n);
    const path = new Array<{ x: number; y: number }>(n);
    for (let i = 0; i < n; i++) {
      const u = i + start;
      const t = cross + shift(u);
      const x = vertical ? left + t : i, y = vertical ? i : top + t;
      path[i] = { x: x * scale, y: y * scale };
      ridge[i] = (t - crossCenter) * (vertical ? -1 : 1);
      if (u < 0 || u >= height || t < 0 || t >= width - 1) continue;
      const index = Math.floor(y) * w + Math.floor(x);
      indices[i] = index;
      next[i] = index + (vertical ? 1 : w);
      fraction[i] = (vertical ? x : y) % 1;
      profile[i] = (pixels[index] * (1 - fraction[i]) + pixels[next[i]] * fraction[i] - low) / (high - low);
      valid[i] = 1;
    }
    // The supported region remains in full image coordinates. Samples
    // beyond it remain unknown when the clock is extended to the camera.
    traces.push({ profile, valid, path, ridge, offset: (cross - crossCenter) * (vertical ? -1 : 1),
      sigma: .65, clipped: true, samples: { indices, interpolation: { next, fraction } } });
  }
  if (vertical) traces.reverse();
  const phase = (offset: number) => offset * shear * (vertical ? -1 : 1);
  const firstSlot = Math.floor(-along.phase / along.pitch), lastSlot = Math.ceil((height - along.phase) / along.pitch);
  const lattice = Array.from({ length: lastSlot - firstSlot + 1 },
    (_, i) => (firstSlot + i) * along.pitch + along.phase - start);
  return buildSharedLinearGrid(img, raster, traces, transform, transversePitch, { lattice, phase },
    denseClockLevels(traces.map(t => t.profile), true), prepare);
}

function fitSharedLinearClock(
  img: RingImage,
  raster: PixelRaster,
  traces: LinearTrace[],
  transform: Float64Array,
  spacing: number,
  prepare?: PrepareLayout,
  dense = false,
  clockTraces = traces,
): ChipGridReadout | undefined {
  // Optical transitions shared across LEDs establish a common clock. No
  // fixed LED count, QR dimension, or protocol payload enters this inference.
  if(clockTraces.length>=3){
    const events: { at: number; offset: number }[] = [];
    const levels = dense ? denseClockLevels(traces.map(t => t.profile)) : undefined;
    // Interpolated camera-intersection slots retain samples, but only
    // independently measured tracks can establish the shared clock.
    for (const t of clockTraces) {
      let state = false, before = 0;
      for (let i = 0; i < t.profile.length; i++) {
        const value = levels ? t.profile[i] / levels.high[i] : t.profile[i];
        const next: boolean = i === 0 ? value > .5 : state ? value >= .4 : value > .6;
        if (i > 0 && next !== state && t.valid[i] && t.valid[i - 1]) {
          events.push({ at: i - 1 + (.5 - before) / (value - before), offset: t.offset });
        }
        state = next;
        before = value;
      }
    }
    // One continuous transverse phase preserves cell indices after shear wraps
    // across a pitch. Estimate its slope from pooled optical edge concentration.
    const n=traces[0].profile.length,phasePad=Math.ceil(Math.max(...traces.map(t=>Math.abs(t.offset))))+2;
    const densitySize=n+2*phasePad,span=Math.max(1,...traces.map(t=>t.offset))-Math.min(0,...traces.map(t=>t.offset));
    const bins=new Float64Array(densitySize);
    const concentration=(slope:number)=>{
      bins.fill(0);
      for(const e of events){const at=e.at-slope*e.offset+phasePad,i=Math.floor(at),f=at-i;if(i>=0&&i+1<bins.length){bins[i]+=1-f;bins[i+1]+=f;}}
      let score=0;for(let i=1;i<bins.length-1;i++){const v=bins[i-1]+2*bins[i]+bins[i+1];score+=v*v;}return score;
    };
    let slope=0,bestPhaseScore=concentration(0);
    const slopeStep=Math.max(.002,1/span);
    for(let candidate=-1;candidate<=1;candidate+=slopeStep){const score=concentration(candidate);if(score>bestPhaseScore){bestPhaseScore=score;slope=candidate;}}
    const coarse=slope;
    for(let j=-8;j<=8;j++){const candidate=coarse+j*slopeStep/8,score=concentration(candidate);if(score>bestPhaseScore){bestPhaseScore=score;slope=candidate;}}
    let phase=(offset:number)=>slope*offset;
    const pooled=(shift:(offset:number)=>number)=>{
      const density=new Float64Array(densitySize);
      for(const e of events){const at=e.at-shift(e.offset)+phasePad,i=Math.floor(at),f=at-i;if(i>=0&&i+1<density.length){density[i]+=1-f;density[i+1]+=f;}}return density;
    };
    // Reuse calibration regression to refine subpixel phase from matched bands.
    // The continuous initial slope supplies correspondence through phase wraps.
    const preliminary=pooled(phase),phasePeaks:number[]=[];
    for(let i=2;i<preliminary.length-2;i++){
      const value=preliminary[i-1]+2*preliminary[i]+preliminary[i+1];
      if(value>=3&&value>=preliminary[i-2]+2*preliminary[i-1]+preliminary[i]&&value>preliminary[i]+2*preliminary[i+1]+preliminary[i+2])phasePeaks.push(i-phasePad);
    }
    const phaseInputs:{v:number}[]=[],phaseTargets:{shift:number}[]=[];
    for(const e of events){const at=e.at-phase(e.offset);let closest=Infinity,edge=0;for(const p of phasePeaks)if(Math.abs(at-p)<closest){closest=Math.abs(at-p);edge=p;}
      if(closest<2){phaseInputs.push({v:e.offset/span});phaseTargets.push({shift:e.at-edge});}}
    if(phaseInputs.length>=12){
      const model=new Regression<{v:number},{shift:number}>(['v'],['shift'],{ply:[1,0],log:[],exp:[]}).fit(phaseInputs,phaseTargets);
      const [linear, constant] = model.parameters.shift;
      if (Number.isFinite(linear) && Number.isFinite(constant)) phase = offset => linear * (offset/span) + constant;
    }
    const density=pooled(phase);
    const radius=Math.max(1,Math.min(8,Math.round(traces.reduce((v,t)=>v+t.sigma,0)/traces.length)*2));
    const smoothed=Float64Array.from(density,(_,i)=>{let v=0;for(let j=-radius;j<=radius;j++)v+=(density[i+j]??0)*Math.exp(-j*j/(2*radius*radius));return v;});
    const maximum=Math.max(...smoothed),peaks:number[]=[];
    for(let i=radius+1;i<smoothed.length-radius-1;i++)if(smoothed[i]>=Math.max(1.5,maximum*.09)&&smoothed[i]>=smoothed[i-1]&&smoothed[i]>smoothed[i+1]){
      if(peaks.length&&i-peaks.at(-1)!<3*radius){if(smoothed[i]>smoothed[peaks.at(-1)!])peaks[peaks.length-1]=i;}else peaks.push(i);
    }
    const initialGaps=peaks.slice(1).map((v,i)=>v-peaks[i]).sort((a,b)=>a-b);
    const middle=initialGaps[Math.floor(initialGaps.length/2)]??0;
    // An isolated shoulder cannot establish a sub-cell clock. Retain the
    // stronger band when two candidates are much closer than supported gaps.
    for(let i=1;i<peaks.length;){if(peaks[i]-peaks[i-1]<middle*.55){if(smoothed[peaks[i]]>smoothed[peaks[i-1]])peaks[i-1]=peaks[i];peaks.splice(i,1);}else i++;}
    const gaps=peaks.slice(1).map((v,i)=>v-peaks[i]).sort((a,b)=>a-b);
    if(peaks.length>=6){
      const pitch=gaps[Math.floor(gaps.length*.5)];
      const consistent=gaps.filter(v=>Math.abs(v/pitch-Math.round(v/pitch))<.35).length/gaps.length;
      if(pitch>3*radius&&consistent>.75){
        const lattice=[peaks[0]-phasePad];for(let i=1;i<peaks.length;i++){const a=peaks[i-1]-phasePad,b=peaks[i]-phasePad,count=Math.max(1,Math.round((b-a)/pitch));for(let k=1;k<=count;k++)lattice.push(a+(b-a)*k/count);}
        return buildSharedLinearGrid(img, raster, traces, transform, spacing, { lattice, phase }, levels, prepare);
      }
    }
  }
}

function buildSharedLinearGrid(
  img: RingImage,
  raster: PixelRaster,
  traces: LinearTrace[],
  transform: Float64Array,
  spacing: number,
  { lattice, phase }: LongitudinalClock,
  levels: DenseLevels | undefined,
  prepare?: PrepareLayout,
  sweep = false,
): ChipGridReadout | undefined {
  const { w, h, scale } = raster;
  const [globalStart, cx, cy, ux, uy] = transform;
  const n = traces[0].profile.length;
  const dense = levels !== undefined;
  // Extrapolate phase and local endpoint pitch to camera edges. Geometry
  // comes from optical transitions, never QR or protocol dimensions.
  const leftPitch=lattice[1]-lattice[0],rightPitch=lattice.at(-1)!-lattice.at(-2)!;
  const minPhase=Math.min(...traces.map(t=>phase(t.offset))),maxPhase=Math.max(...traces.map(t=>phase(t.offset)));
  while(lattice[0]>-maxPhase && lattice.length<2049)lattice.unshift(lattice[0]-leftPitch);
  while(lattice.at(-1)!<n-1-minPhase && lattice.length<2049)lattice.push(lattice.at(-1)!+rightPitch);
  // Keep every intersecting tile; missing samples never become black.
  // More than half the inferred area and observed support permit confidence.
  if((lattice.length-1)*traces.length<=65536){
    const prepared: PreparedRow[] = [];
    const normalized = levels && new Float64Array(levels.high.length);
    const shared=traces.map((t,latticeRow)=>{
      const shift = phase(t.offset);
      const bounds=lattice.map(v=>v+shift);
      const fit = prepareObservedChipCells(t.profile.length, bounds, t.sigma, t.valid);
      if (!fit) return null;
      const row = fit(levels ? normalizeDenseProfile(t.profile, levels, normalized!) : t.profile);
      const measured = { ...row, latticeRow, unknownEnds: false, clipped: t.clipped,
        sampling: { ...row.sampling!, pathStart: 0 },
        pitches: row.pitches.map(v => v * scale), minChipPx: row.minChipPx * scale, path: t.path };
      if (prepare) {
        const samples = t.samples ?? { indices: Int32Array.from(t.path, point => {
          const x = Math.round(point.x / scale), y = Math.round(point.y / scale);
          return x >= 0 && y >= 0 && x < w && y < h ? y * w + x : -1;
        }) };
        prepared.push({ row: measured, fit, ...samples });
      }
      return measured;
    }).filter((r): r is NonNullable<typeof r> => !!r);
    const geometry:NonNullable<ChipGridReadout['geometry']>={kind:'linear',width:img.width,height:img.height,axis:{x:ux,y:uy},origin:{x:cx*scale,y:cy*scale},boundaries:lattice.map(v=>(v+globalStart)*scale),transverseSpacing:spacing*scale,domain:'camera-intersections'};
    const reason = sweep ? "Tracked local optical pitch and normalized carrier levels across the visible strip." : dense ?
      'Shared optical clock and close-spaced edge phase fitted in the visible strip. Hidden clock subdivisions remain ambiguous.' :
      'Shared optical clock and continuous strip phase fitted across the full camera view. Partly visible cells retain geometry; confidence requires more than half the cell area and observed samples. Hidden clock subdivisions remain ambiguous.';
    const grid:ChipGridReadout={status:'ambiguous',aligned:true,geometry,reason,rows:shared,quality:Math.min(...shared.map(r=>r.quality))};
    for(let r=0;r<shared.length;r++){
      const row=shared[r],t=traces[row.latticeRow];
      const fractions=row.confidences.map((_,c)=>{
        const polygon=chipGridSourceCellFootprint(grid,shared,r,c,false);
        if(!polygon)return 0;
        if (sweep && polygon.every(p => p.x >= 0 && p.y >= 0 && p.x <= img.width && p.y <= img.height)) return 1;
        const area=polygonArea(polygon);
        const fraction=area>0?Math.max(0,Math.min(1,polygonArea(clipChipGridFootprint(polygon,img.width,img.height))/area)):0;
        return Math.abs(fraction-.5)<1e-10?.5:fraction;
      });
      Object.assign(row,{visibleFractions:fractions,valid:fractions.map((fraction,c)=>chipCellHasConfidence(fraction,t.valid,row.sampling.boundaries[c],row.sampling.boundaries[c+1]))});
    }
    grid.rows=shared.filter(row=>row.visibleFractions!.some(v=>v>0));
    // The matrix bounds only the camera intersections. Keep minority
    // tiles and dark margins, trimming solely wholly invisible edges.
    let first=lattice.length-1,last=-1;
    for(const row of grid.rows)for(let c=0;c<row.visibleFractions!.length;c++)if(row.visibleFractions![c]>0){first=Math.min(first,c);last=Math.max(last,c);}
    if(last>=first){
      geometry.boundaries=geometry.boundaries!.slice(first,last+2);
      for(const row of grid.rows){
        row.confidences=row.confidences.slice(first,last+1);
        row.pitches=row.pitches.slice(first,last+1);
        row.valid=row.valid!.slice(first,last+1);
        row.visibleFractions=row.visibleFractions!.slice(first,last+1);
        row.sampling!.boundaries=row.sampling!.boundaries.slice(first,last+2);
        row.sourceRange=[row.sampling!.boundaries[0],row.sampling!.boundaries.at(-1)!];
        row.minChipPx=Math.min(...row.pitches);
      }
      const oriented = cameraOrientedGrid(grid, scale);
      prepare?.(oriented, prepared, first, last, sweep ? "sweep" : levels ? levels.pedestal ? "glare" : "dense" : undefined);
      return oriented;
    }
  }
}
