// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

import * as nativeVision from "core/Vision";

import type {
  CheckerCell,
  CheckerDecoderOptions,
  CheckerDecoderParams,
  CheckerPoint,
  CheckerReadout,
  CheckerSource,
  CheckerTrajectory,
  CheckerValues,
} from "@lib/checker-decoder.js";
import { intensityAt, type CheckerImage as Image } from "@lib/checker-detail.js";
import { findCheckerBands, type CheckerBands } from "./checker-bands.js";
import { prepareDecoderPsf, samePsfSelection, type DecoderPsf, type DecoderPsfFocus } from "@lib/decoder-psf.js";
import type { KernelFrame, VisionKernel } from "./vision-kernel.js";

const { maxChannelRaster } = nativeVision;

type Spot = CheckerPoint & { peak: number; radiusX: number; radiusY: number };
type Step = CheckerPoint & { row: number; column: number };

const MIN_SPOTS = 12;
const MAX_SPOTS = 16_384;
/** Cones searched about the scan and strip axes, as slopes. In a lattice much
 *  longer one way than the other, the diagonal neighbor lies inside the wide one. */
const AXIS_SLOPES = [0.33, 0.12];
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const magnitude = ({ x, y }: CheckerPoint) => Math.hypot(x, y);
const unit = ({ x, y }: CheckerPoint): CheckerPoint => {
  const length = Math.hypot(x, y);
  return { x: x / length, y: y / length };
};

function findSpots(image: Image, marks: Uint8Array, queue: Int32Array): Spot[] {
  const { data, width, height, channels } = image;
  const length = width * height;
  const histogram = new Uint32Array(256);
  if (!length || data.length < length * channels || (channels !== 1 && channels < 3)) return [];
  for (let i = 0; i < length; i += 7) histogram[intensityAt(image, i)]++;
  const samples = Math.ceil(length / 7);
  let floor = 0;
  let accumulated = histogram[0];
  while (accumulated < samples * 0.5) accumulated += histogram[++floor];
  let bright = 255;
  accumulated = histogram[bright];
  while (accumulated < samples * 0.002) accumulated += histogram[--bright];
  if (bright - floor < 10) {
    // A partly cropped or sparse pattern can occupy less than 0.2% of the image.
    for (let i = 255; i > bright; i--) {
      if (histogram[i] < 2) continue;
      bright = i;
      break;
    }
  }
  if (bright - floor < 7) return [];
  const threshold = floor + Math.max(5, Math.floor((bright - floor) * 0.28));
  marks.fill(0);
  const spots: Spot[] = [];
  const maxArea = Math.max(256, length / 800);
  // Every connected component with at least two pixels intersects this
  // sampling parity. Region growing still uses every pixel for subpixel fits.
  for (let y = 0; y < height; y++) {
    const end = (y + 1) * width;
    for (let i = y * width + (y % 2); i < end; i += 2) {
      if (marks[i] || intensityAt(image, i) < threshold) continue;
      let count = 1;
      let sum = 0, sumX = 0, sumY = 0, peak = 0;
      let minX = width, minY = height, maxX = 0, maxY = 0;
      queue[0] = i;
      marks[i] = 1;
      for (let head = 0; head < count; head++) {
        const index = queue[head];
        const cx = index % width;
        const cy = (index / width) | 0;
        const intensity = intensityAt(image, index);
        const weight = intensity - threshold + 1;
        sum += weight;
        sumX += weight * cx;
        sumY += weight * cy;
        peak = Math.max(peak, intensity);
        minX = Math.min(minX, cx);
        minY = Math.min(minY, cy);
        maxX = Math.max(maxX, cx);
        maxY = Math.max(maxY, cy);
        const left = index - 1, right = index + 1, up = index - width, down = index + width;
        if (cx > 0 && !marks[left] && intensityAt(image, left) >= threshold) {
          marks[left] = 1;
          queue[count++] = left;
        }
        if (cx + 1 < width && !marks[right] && intensityAt(image, right) >= threshold) {
          marks[right] = 1;
          queue[count++] = right;
        }
        if (up >= 0 && !marks[up] && intensityAt(image, up) >= threshold) {
          marks[up] = 1;
          queue[count++] = up;
        }
        if (down < length && !marks[down] && intensityAt(image, down) >= threshold) {
          marks[down] = 1;
          queue[count++] = down;
        }
      }
      if (count >= 3 && count <= maxArea) {
        const x = sumX / sum, y = sumY / sum;
        spots.push({ x, y, peak, radiusX: Math.ceil(Math.max(x - minX, maxX - x)) + 2,
          radiusY: Math.ceil(Math.max(y - minY, maxY - y)) + 2 });
        if (spots.length > MAX_SPOTS) return [];
      }
    }
  }
  return spots;
}

/** The first same-parity neighbors in the commanded strip and scan directions
 *  span TWO logical columns/rows. Searching along these directions before
 *  fitting diagonals rejects the rotated, fully occupied spot-lattice basis. */
function estimateStep(spots: Spot[], axis: CheckerPoint, slope: number): CheckerPoint | undefined {
  const xs: number[] = [];
  const ys: number[] = [];
  const skip = Math.max(1, Math.floor(spots.length / 80));
  for (let i = 0; i < spots.length; i += skip) {
    const from = spots[i];
    let distance = Infinity;
    let best: Spot | undefined;
    for (const candidate of spots) {
      const x = candidate.x - from.x;
      const y = candidate.y - from.y;
      const along = x * axis.x + y * axis.y;
      if (along < 3 || Math.abs(x * axis.y - y * axis.x) > slope * along) continue;
      const squared = x * x + y * y;
      if (squared >= distance) continue;
      best = candidate;
      distance = squared;
    }
    if (best) {
      xs.push((best.x - from.x) / 2);
      ys.push((best.y - from.y) / 2);
    }
  }
  return xs.length >= 4 ? { x: median(xs), y: median(ys) } : undefined;
}

function findSteps(spots: Spot[], slope: number, prior?: CheckerTrajectory): { row: CheckerPoint; column: CheckerPoint } | undefined {
  const scanAxis = unit(prior?.scanAxis ?? { x: 0, y: 1 });
  const stripAxis = unit(prior?.stripAxis ?? { x: scanAxis.y, y: -scanAxis.x });
  if (![scanAxis.x, scanAxis.y, stripAxis.x, stripAxis.y].every(Number.isFinite)) return;
  if (Math.abs(scanAxis.x * stripAxis.y - scanAxis.y * stripAxis.x) < 0.6) return;
  const row = estimateStep(spots, scanAxis, slope);
  const column = estimateStep(spots, stripAxis, slope);
  if (!row || !column) return;
  const angleSine = Math.abs(row.x * column.y - row.y * column.x) / (magnitude(row) * magnitude(column));
  if (angleSine < 0.65) return;
  return { row, column };
}

function spatialIndex(spots: readonly CheckerPoint[], size: number, width: number) {
  const stride = Math.ceil(width / size) + 2;
  const bins = new Map<number, number[]>();
  const key = (x: number, y: number) => y * stride + x;
  spots.forEach((spot, i) => {
    const binKey = key(Math.floor(spot.x / size), Math.floor(spot.y / size));
    const bin = bins.get(binKey);
    if (bin) bin.push(i);
    else bins.set(binKey, [i]);
  });
  return (x: number, y: number, range: number): number => {
    let best = -1;
    let squared = range * range;
    const lastY = Math.floor((y + range) / size);
    const lastX = Math.floor((x + range) / size);
    for (let by = Math.floor((y - range) / size); by <= lastY; by++) {
      for (let bx = Math.floor((x - range) / size); bx <= lastX; bx++) {
        const bin = bins.get(key(bx, by));
        if (!bin) continue;
        for (const i of bin) {
          const dx = spots[i].x - x;
          const dy = spots[i].y - y;
          const distance = dx * dx + dy * dy;
          if (distance >= squared) continue;
          best = i;
          squared = distance;
        }
      }
    }
    return best;
  };
}

const OFFSETS = [
  [1, 1], [1, -1], [0, 2], [2, 0],
  [-1, -1], [-1, 1], [0, -2], [-2, 0],
] as const;

type IndexedSpot = Spot & { row: number; column: number; index: number };
type Lattice = {
  points: IndexedSpot[];
  links: Int32Array;
  steps: Step[];
  row: CheckerPoint;
  column: CheckerPoint;
  bands?: { bounds: CheckerBands["bounds"]; prior?: CheckerTrajectory };
};

function latticeSteps(row: CheckerPoint, column: CheckerPoint): Step[] {
  return OFFSETS.map(([r, c]) => ({
    row: r, column: c, x: r * row.x + c * column.x, y: r * row.y + c * column.y,
  }));
}

function fitLattice(spots: Spot[], image: Image, prior?: CheckerTrajectory): Lattice | undefined {
  for (const slope of AXIS_SLOPES) {
    const fit = fitBasis(spots, image, slope, prior);
    if (fit) return fit;
  }
}

function fitBasis(spots: Spot[], image: Image, slope: number, prior?: CheckerTrajectory): Lattice | undefined {
  const basis = findSteps(spots, slope, prior);
  if (!basis) return;
  const { row, column } = basis;
  const scale = Math.min(magnitude(row), magnitude(column));
  const steps = latticeSteps(row, column);
  const find = spatialIndex(spots, scale, image.width);
  const links = new Int32Array(spots.length * steps.length).fill(-1);
  for (let i = 0; i < spots.length; i++) {
    const point = spots[i];
    steps.forEach((s, d) => {
      links[i * steps.length + d] = find(point.x + s.x, point.y + s.y, Math.max(2, scale * 0.55));
    });
  }

  // Reciprocal edges prevent one outlier from claiming multiple grid sites.
  const seen = new Uint8Array(spots.length);
  let largest: IndexedSpot[] = [];
  for (let i = 0; i < spots.length; i++) {
    if (seen[i]) continue;
    const component: IndexedSpot[] = [{ ...spots[i], index: i, row: 0, column: 0 }];
    const assigned = new Map<number, IndexedSpot>([[i, component[0]]]);
    const occupied = new Set<number>([0]);
    let conflicts = 0, diagonal = 0, alongScan = 0, alongStrip = 0;
    seen[i] = 1;
    for (let j = 0; j < component.length; j++) {
      const point = component[j];
      steps.forEach((step, d) => {
        const index = links[point.index * steps.length + d];
        if (index < 0 || links[index * steps.length + ((d + 4) % 8)] !== point.index) return;
        if (step.row && step.column) diagonal++;
        else if (step.row) alongScan++;
        else alongStrip++;
        const r = point.row + step.row, c = point.column + step.column;
        const current = assigned.get(index);
        if (current) {
          if (current.row !== r || current.column !== c) conflicts++;
          return;
        }
        const key = r * 131_072 + c;
        if (seen[index] || occupied.has(key)) {
          conflicts++;
          return;
        }
        const next = { ...spots[index], index, row: r, column: c };
        assigned.set(index, next);
        occupied.add(key);
        component.push(next);
        seen[index] = 1;
      });
    }
    if (conflicts > component.length * 0.04 || !alongScan || !alongStrip ||
        diagonal < component.length || component.length <= largest.length) continue;
    largest = component;
  }
  if (largest.length < MIN_SPOTS || largest.length < spots.length * 0.40) return;
  const minRow = Math.min(...largest.map(p => p.row));
  const maxRow = Math.max(...largest.map(p => p.row));
  const minColumn = Math.min(...largest.map(p => p.column));
  const maxColumn = Math.max(...largest.map(p => p.column));
  if ((prior?.rows && maxRow - minRow >= prior.rows) ||
      (prior?.columns && maxColumn - minColumn >= prior.columns)) return;
  // Absolute parity cannot be observed in a cropped frame, but retain a single
  // relative parity and make the first layout's row/column indices nonnegative.
  for (const p of largest) {
    p.row -= minRow;
    p.column -= minColumn;
  }
  return { points: largest, links, steps, row, column };
}

function fitTrajectoryCandidate(spots: Spot[], image: Image, opts: CheckerDecoderOptions): Lattice | undefined {
  const priors = opts.trajectory
    ? [opts.trajectory, ...(opts.trajectoryAlternates ?? [])]
    : opts.trajectoryAlternates ?? [];
  if (!priors.length) return fitLattice(spots, image);
  return pickTrajectory(priors.flatMap(prior => {
    const fit = fitLattice(spots, image, prior);
    return fit ? [fit] : [];
  }));
}

function pickTrajectory(candidates: Lattice[]): Lattice | undefined {
  candidates.sort((a, b) => b.points.length - a.points.length);
  const [best, ...rest] = candidates;
  if (!best) return;
  const sameAxis = (a: CheckerPoint, b: CheckerPoint) =>
    Math.abs(a.x*b.x + a.y*b.y) >= .996 * magnitude(a) * magnitude(b);
  // A reflected prior can exchange scan and strip on a symmetric field.
  // Equal optical support does not establish which physical indices to report.
  const ambiguous = rest.some(alternate => alternate.points.length >= .94 * best.points.length &&
    (!sameAxis(best.row, alternate.row) || !sameAxis(best.column, alternate.column)));
  return ambiguous ? undefined : best;
}

function bandsLattice(fit: CheckerBands, prior?: CheckerTrajectory): Lattice {
  const { row, column, spots, bounds } = fit;
  const steps = latticeSteps(row, column);
  const points = spots.map((spot, index) => ({ ...spot, index }));
  const labels = new Map(points.map(p => [p.row * 131_072 + p.column, p.index]));
  const links = new Int32Array(points.length * steps.length);
  for (const p of points) {
    steps.forEach((step, d) => {
      links[p.index * steps.length + d] = labels.get((p.row + step.row) * 131_072 + p.column + step.column) ?? -1;
    });
  }
  return { points, steps, links, row, column, bands: { bounds, prior } };
}

function fitBandCandidate(image: Image, opts: CheckerDecoderOptions): Lattice | undefined {
  const priors = [opts.trajectory, ...(opts.trajectoryAlternates ?? [])];
  return pickTrajectory(priors.flatMap(prior => {
    const fit = findCheckerBands(image, prior);
    return fit ? [bandsLattice(fit, prior)] : [];
  }));
}

/** Check unsampled neighborhoods for entering evidence. Rotating phases
 * cover the raster and leave current pixel fitting to the local trackers. */
function watchOutsideSpots(image: Image, lattice: Lattice) {
  const { width, height } = image;
  const thresholds = new Uint8Array(width * height);
  const phaseCount = lattice.bands ? 16 : 4;
  const contrast = Math.max(9, Math.round(median(lattice.points.map(p => p.peak)) * .14));
  for (let i = 0; i < thresholds.length; i++) {
    thresholds[i] = Math.min(255, intensityAt(image, i) + contrast);
  }
  for (const point of lattice.points) {
    const cx = Math.round(point.x), cy = Math.round(point.y);
    const left = Math.max(0, cx - point.radiusX - 2), right = Math.min(width, cx + point.radiusX + 3);
    const top = Math.max(0, cy - point.radiusY - 2), bottom = Math.min(height, cy + point.radiusY + 3);
    for (let y = top; y < bottom; y++) thresholds.fill(255, y * width + left, y * width + right);
  }

  return (current: Image, frame: number) => {
    for (let i = frame % phaseCount; i < thresholds.length; i += phaseCount) {
      if (intensityAt(current, i) <= thresholds[i]) continue;
      const x = i % width;
      // Require a connected bright component rather than an isolated hot pixel.
      let neighbors = 0;
      if (x > 0 && intensityAt(current, i - 1) > thresholds[i - 1]) neighbors++;
      if (x + 1 < width && intensityAt(current, i + 1) > thresholds[i + 1]) neighbors++;
      if (i >= width && intensityAt(current, i - width) > thresholds[i - width]) neighbors++;
      if (i + width < thresholds.length && intensityAt(current, i + width) > thresholds[i + width]) neighbors++;
      if (neighbors >= 2) return true;
    }
    return false;
  };
}

/** Refresh compact neighborhoods of the fitted chips from the current frame.
 *  Geometry is rebuilt from those measured centroids. A changed field, blurred
 *  or merged spot forces acquisition, as does new evidence outside the fitted field. */
function trackLattice(lattice: Lattice, image: Image): Lattice | undefined {
  const { width, height } = image;
  const scale = Math.min(magnitude(lattice.row), magnitude(lattice.column));
  const maxDrift = Math.min(scale * 0.19, 4);
  const points: IndexedSpot[] = [];
  for (const point of lattice.points) {
    if (Math.hypot(point.radiusX, point.radiusY) > scale * 0.62) return;
    const cx = Math.round(point.x), cy = Math.round(point.y);
    const left = Math.max(0, cx - point.radiusX), right = Math.min(width - 1, cx + point.radiusX);
    const top = Math.max(0, cy - point.radiusY), bottom = Math.min(height - 1, cy + point.radiusY);
    const floor = Math.min(
      intensityAt(image, top * width + left), intensityAt(image, top * width + right),
      intensityAt(image, bottom * width + left), intensityAt(image, bottom * width + right),
    );
    let peak = 0;
    for (let y = Math.max(top, cy - 2); y <= Math.min(bottom, cy + 2); y++) {
      for (let x = Math.max(left, cx - 2); x <= Math.min(right, cx + 2); x++) {
        peak = Math.max(peak, intensityAt(image, y * width + x));
      }
    }
    if (peak - floor < Math.max(7, point.peak * 0.19)) return;
    const threshold = floor + Math.max(5, Math.floor((peak - floor) * 0.19));
    let sum = 0, sx = 0, sy = 0, measuredPeak = peak;
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const intensity = intensityAt(image, y * width + x);
        if (intensity < threshold) continue;
        // If a real (non-image-edge) measurement boundary is illuminated,
        // reacquire the chip extent from the full component.
        if (((x === left && left > 0) || (x === right && right < width - 1) ||
              (y === top && top > 0) || (y === bottom && bottom < height - 1)) &&
              intensity > floor + (peak - floor) * 0.6) return;
        const weight = intensity - threshold + 1;
        sum += weight;
        sx += x * weight;
        sy += y * weight;
        measuredPeak = Math.max(measuredPeak, intensity);
      }
    }
    const x = sx / sum, y = sy / sum;
    if (!sum || Math.hypot(x - point.x, y - point.y) > maxDrift) return;
    points.push({ ...point, x, y, peak: measuredPeak });
  }
  return { ...lattice, points };
}

function clipBisector(polygon: CheckerPoint[], x: number, y: number): CheckerPoint[] {
  const result: CheckerPoint[] = [];
  const edge = (x * x + y * y) / 2;
  let a = polygon[polygon.length - 1];
  let fa = a.x * x + a.y * y - edge;
  for (const b of polygon) {
    const fb = b.x * x + b.y * y - edge;
    if ((fa < 0) !== (fb < 0)) {
      const t = fa / (fa - fb);
      result.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
    }
    if (fb < 0) result.push(b);
    a = b;
    fa = fb;
  }
  return result;
}

function buildCells(lattice: Lattice): CheckerCell[] {
  const { points, steps, links, row, column } = lattice;
  const radius = 2 * Math.max(magnitude(row), magnitude(column));
  const shortAxis = magnitude(row) < magnitude(column) ? 3 : 2;
  const inliers = new Map(points.map(point => [point.index, point]));
  return points.map(point => {
    let polygon = [
      { x: -radius, y: -radius }, { x: radius, y: -radius },
      { x: radius, y: radius }, { x: -radius, y: radius },
    ];
    for (const d of [0, 1, shortAxis, 4, 5, shortAxis + 4]) {
      const step = steps[d];
      const neighbor = inliers.get(links[point.index * steps.length + d]);
      const observed = neighbor && neighbor.row - point.row === step.row &&
        neighbor.column - point.column === step.column;
      polygon = clipBisector(polygon, observed ? neighbor.x - point.x : step.x,
        observed ? neighbor.y - point.y : step.y);
    }
    return {
      row: point.row, column: point.column, peak: point.peak,
      center: { x: point.x, y: point.y },
      polygon: polygon.map(p => ({ x: p.x + point.x, y: p.y + point.y })),
    };
  });
}

/** A dense periodic field can move by one repeat while most interiors still
 * match. Check its observed transverse ends and longitudinal span as well. */
function sameBandField(current: Lattice, previous: Lattice, rowOffset: number): boolean {
  const scan = unit(current.bands?.prior?.scanAxis ?? { x: 0, y: 1 });
  const extents = (points: IndexedSpot[]) => {
    const rows = new Map<number, { low: number; high: number; sum: number; count: number }>();
    for (const p of points) {
      const u = p.x * scan.y - p.y * scan.x;
      const v = p.x * scan.x + p.y * scan.y;
      let ends = rows.get(p.row);
      if (!ends) rows.set(p.row, ends = { low: u, high: u, sum: 0, count: 0 });
      ends.low = Math.min(ends.low, u);
      ends.high = Math.max(ends.high, u);
      ends.sum += v;
      ends.count++;
    }
    return rows;
  };
  const next = extents(current.points);
  const old = extents(previous.points);
  const span = (rows: ReturnType<typeof extents>) => {
    const centers = [...rows.values()].map(row => row.sum / row.count);
    return [Math.min(...centers), Math.max(...centers)];
  };
  const [start, end] = span(next);
  const [oldStart, oldEnd] = span(old);
  const along = .23 * magnitude(current.row);
  if (Math.abs(start - oldStart) > along || Math.abs(end - oldEnd) > along) return false;

  const left: number[] = [];
  const right: number[] = [];
  for (const [row, ends] of next) {
    const other = old.get(row + rowOffset);
    if (!other || Math.min(ends.count, other.count) < 8) continue;
    left.push(ends.low - other.low);
    right.push(ends.high - other.high);
  }
  const across = .55 * magnitude(current.column);
  return left.length >= .72 * Math.min(next.size, old.size) &&
    Math.abs(median(left)) <= across && Math.abs(median(right)) <= across;
}

export function createCheckerReader() {
  let marks = new Uint8Array(0), queue = new Int32Array(0);
  let mono = new Uint8Array(0);
  let previous: CheckerReadout | undefined;
  let previousLattice: Lattice | undefined;
  let outsideChanged: ReturnType<typeof watchOutsideSpots> | undefined;
  let framesSinceFit = 0;
  let layoutId = 0;
  let geometry = "";
  return {
    read(sourceImage: Image, opts: CheckerDecoderOptions, stamp: Omit<CheckerSource,
      "contextId" | "layoutId" | "width" | "height">): CheckerReadout {
      const { width, height, channels, data } = sourceImage;
      let image = sourceImage;
      if (typeof maxChannelRaster === "function" && (channels === 3 || channels === 4) &&
          width * height > 0 && data.length >= width * height * channels) {
        if (mono.length !== width * height) mono = new Uint8Array(width * height);
        maxChannelRaster(data, channels, mono);
        image = { width, height, channels: 1, data: mono };
      }
      const key = JSON.stringify([opts.contextId, opts.trajectory, opts.trajectoryAlternates, width, height, stamp.originX, stamp.originY]);
      if (key !== geometry) {
        geometry = key;
        previous = undefined;
        previousLattice = undefined;
        outsideChanged = undefined;
      }
      if (marks.length !== width * height) {
        marks = new Uint8Array(width * height);
        queue = new Int32Array(width * height);
      }
      const previousBands = previousLattice?.bands;
      const trackingAllowed = !outsideChanged?.(image, framesSinceFit);
      const bandFit = previousBands && trackingAllowed
        ? findCheckerBands(image, previousBands.prior, previousBands.bounds)
        : undefined;
      const tracked = bandFit ? bandsLattice(bandFit, previousBands?.prior) :
        previousLattice && !previousBands && trackingAllowed && framesSinceFit < 300
          ? trackLattice(previousLattice, image) : undefined;
      const spots = tracked ? [] : findSpots(image, marks, queue);
      const lattice = tracked ?? (spots.length >= MIN_SPOTS ? fitTrajectoryCandidate(spots, image, opts) : undefined) ??
        fitBandCandidate(image, opts);
      framesSinceFit = tracked ? framesSinceFit + 1 : 0;
      const source: CheckerSource = { ...stamp, contextId: opts.contextId, layoutId, width, height };
      if (!lattice) {
        if (previous) layoutId++;
        previous = undefined;
        previousLattice = undefined;
        outsideChanged = undefined;
        return { ok: false, reason: spots.length < MIN_SPOTS ? "too few spots" : "no scan-aligned lattice",
          source: { ...source, layoutId }, cells: [] };
      }
      const pitch = { row: magnitude(lattice.row), column: magnitude(lattice.column) };
      let sameLayout = !!tracked && !lattice.bands;
      if (!sameLayout && !!lattice.bands === !!previousLattice?.bands && previous?.pitch &&
          Math.abs(pitch.row / previous.pitch.row - 1) < 0.12 &&
          Math.abs(pitch.column / previous.pitch.column - 1) < 0.12) {
        const scale = Math.min(pitch.row, pitch.column);
        const find = spatialIndex(previous.cells.map(c => c.center), scale, width);
        const votes = new Map<number, { row: number; column: number; count: number }>();
        let best: { row: number; column: number; count: number } | undefined;
        let neighbors = 0;
        for (const p of lattice.points) {
          const index = find(p.x, p.y, 0.5 * scale);
          if (index < 0) continue;
          neighbors++;
          const old = previous.cells[index];
          const row = old.row - p.row, column = old.column - p.column;
          const key = row * 131_072 + column;
          let vote = votes.get(key);
          if (!vote) votes.set(key, vote = { row, column, count: 0 });
          vote.count++;
          if (!best || vote.count > best.count) best = vote;
        }
        const smaller = Math.min(lattice.points.length, previous.cells.length);
        // Sparse spot layouts require exact overlap. Dense bands can lose a
        // few weak extrema to ordinary frame noise if their field and phase agree.
        if (best && (lattice.bands && previousLattice
          ? best.count >= .9 * smaller && best.count >= .96 * neighbors && sameBandField(lattice, previousLattice, best.row)
          : best.count === smaller)) {
          for (const p of lattice.points) {
            p.row += best.row;
            p.column += best.column;
          }
          sameLayout = true;
        }
      }
      if (!sameLayout) layoutId++;
      source.layoutId = layoutId;
      const readout: CheckerReadout = { ok: true, source, cells: buildCells(lattice), pitch };
      previous = readout;
      previousLattice = lattice;
      if (!tracked) outsideChanged = watchOutsideSpots(image, lattice);
      return readout;
    },
  };
}

const PSF_INTERVAL_MS = 125;

/** The hovered cell's PSF, measured in this thread at most every 125 ms per eye
 *  and reused until the layout or the hover changes. */
export function createCheckerPsf(now: () => number = () => performance.now()) {
  type Eye = { context: string; focus: DecoderPsfFocus; sample?: DecoderPsf; nextAt: number };
  const eyes = new Map<string, Eye>();
  let requested = false;
  let focusBy: NonNullable<CheckerDecoderParams["psfFocus"]> = {};
  const sameFocus = (a: DecoderPsfFocus, b: DecoderPsfFocus | null | undefined) =>
    !!b && a.requestId === b.requestId && samePsfSelection(a.selectedCell, b.selectedCell);
  return {
    setParams(params: Partial<CheckerDecoderParams>, active: (role: string) => boolean): void {
      if (params.psfFocus !== undefined) focusBy = params.psfFocus;
      if (params.psf !== undefined) requested = params.psf;
      for (const [role, eye] of eyes)
        if (!requested || !active(role) || !sameFocus(eye.focus, focusBy[role])) eyes.delete(role);
    },
    attach(role: string, frame: KernelFrame, readout: CheckerReadout): void {
      const focus = focusBy[role];
      if (!requested || !focus || !readout.ok || !readout.cells.some(cell => samePsfSelection(cell, focus.selectedCell))) {
        eyes.delete(role);
        return;
      }
      const context = `${readout.source.contextId}#${readout.source.layoutId}`;
      let eye = eyes.get(role);
      if (eye?.context !== context || !sameFocus(eye.focus, focus)) eyes.set(role, eye = { context, focus, nextAt: 0 });
      const t = now();
      if (t >= eye.nextAt) {
        eye.nextAt = t + PSF_INTERVAL_MS;
        try {
          const { mat, seq, seqExact } = frame;
          const image = { data: mat, width: mat.shape[1] ?? 0, height: mat.shape[0] ?? 0, channels: mat.channels };
          const measured = prepareDecoderPsf(image, readout.cells)(focus.selectedCell);
          eye.sample = measured && { seq, seqExact, ...focus, tile: measured.tile };
        } catch (error) {
          eye.sample = undefined;
          eye.nextAt = t + 1000;
          console.warn(`Checker PSF: ${String(error)}`);
        }
      }
      if (eye.sample) readout.psf = eye.sample;
    },
  };
}

export function createCheckerKernel(initial: Record<string, unknown>): VisionKernel {
  let enabled = false;
  let roles: CheckerDecoderParams["roles"];
  const readers = new Map<string, ReturnType<typeof createCheckerReader>>();
  const psf = createCheckerPsf();
  const active = (role: string) => enabled && !!roles?.[role] && roles[role]?.enabled !== false;
  const kernel: VisionKernel = {
    setParams(params) {
      const next = params as Partial<CheckerDecoderParams>;
      if (next.enabled !== undefined) enabled = next.enabled;
      if (next.roles !== undefined) roles = next.roles;
      for (const role of readers.keys()) if (!active(role)) readers.delete(role);
      psf.setParams(next, active);
    },
    process(frames) {
      if (!enabled) return null;
      const values: CheckerValues = {};
      for (const [role, frame] of Object.entries(frames)) {
        const options = roles?.[role];
        if (!frame || !options || options.enabled === false) continue;
        let reader = readers.get(role);
        if (!reader) readers.set(role, reader = createCheckerReader());
        const readout = reader.read({
          data: frame.mat,
          width: frame.mat.shape[1] ?? 0,
          height: frame.mat.shape[0] ?? 0,
          channels: frame.mat.channels,
        }, options, {
          seq: frame.seq, seqExact: frame.seqExact,
          originX: frame.originX ?? 0, originY: frame.originY ?? 0,
          deviceTimestamp: frame.deviceTimestamp, deviceTimestampExact: frame.deviceTimestampExact,
        });
        psf.attach(role, frame, readout);
        values[role] = readout;
      }
      return Object.keys(values).length ? { values, frames: [] } : null;
    },
    dispose() { readers.clear(); },
  };
  kernel.setParams(initial);
  return kernel;
}
