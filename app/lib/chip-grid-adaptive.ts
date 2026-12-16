import type { ChipGridReadout } from './chip-grid';
import { cameraOrientedGrid, measureCameraGrid } from './chip-grid-orientation';
import { chipGridSourceCellFootprint, clipChipGridFootprint, polygonArea } from './chip-grid-geometry';
import type { uprightSweep } from './chip-grid-sweep';

type Sweep = Exclude<ReturnType<typeof uprightSweep>, undefined | "missing-clock">;
type Raster = { pixels: Uint8Array; w: number; h: number; scale: number };
const clip = (x: number) => Math.max(0, Math.min(1, x));

/** Valid-only 7 by 7 box average. The window is a background bandwidth,
 * independent of the number, dimensions and contents of the emitted bits. */
function smooth(x: Float32Array, width: number, height: number, valid: Uint8Array) {
  const sums = new Float32Array(x.length), counts = new Uint8Array(x.length);
  const out = new Float32Array(x.length);
  for (let y = 0; y < height; y++) {
    let sum = 0, count = 0;
    for (let c = -3; c < width; c++) {
      const i = y * width + c;
      if (c + 3 < width && valid[i+3]) { sum += x[i+3]; count++; }
      if (c > 3 && valid[i-4]) { sum -= x[i-4]; count--; }
      if (c >= 0) { sums[i] = sum; counts[i] = count; }
    }
  }
  for (let c = 0; c < width; c++) {
    let sum = 0, count = 0;
    for (let y = -3; y < height; y++) {
      const i = y * width + c;
      if (y + 3 < height) { sum += sums[i+3*width]; count += counts[i+3*width]; }
      if (y > 3) { sum -= sums[i-4*width]; count -= counts[i-4*width]; }
      if (y >= 0) out[i] = sum / Math.max(1, count);
    }
  }
  return out;
}

function levels(x: Float32Array, valid: Uint8Array) {
  const scratch = new Float32Array(x.length);
  let n = 0;
  for (let i = 0; i < x.length; i++) if (valid[i]) scratch[n++] = x[i];
  scratch.subarray(0, n).sort();
  return [scratch[Math.floor(.12*n)], scratch[Math.floor(.88*n)]];
}

function blend(diff: Float32Array, area: Float32Array, valid: Uint8Array, nx: number, ny: number) {
  const [black, white] = levels(diff, valid);
  const tmp = new Float32Array(ny);
  for (let c = 0; c < nx; c++) {
    let n = 0;
    for (let i = c; i < diff.length; i += nx) if (valid[i]) tmp[n++] = diff[i];
    if (!n) continue;
    tmp.subarray(0, n).sort();
    let lo = tmp[Math.floor(.12*n)], hi = tmp[Math.floor(.88*n)];
    if (hi-lo < Math.max(4, .4*(white-black))) { lo = black; hi = white; }
    for (let i = c; i < diff.length; i += nx) diff[i] = clip((diff[i]-lo)/Math.max(4, hi-lo));
  }
  const background = smooth(area, nx, ny, valid);
  const occupancy = smooth(diff, nx, ny, valid);
  for (let i = 0; i < area.length; i++) area[i] -= background[i];
  const [lo, hi] = levels(area, valid);
  const span = Math.max(4, hi-lo);
  for (let i = 0; i < area.length; i++) {
    // Restore part of the low-frequency light removed by the area filter.
    // Rely on ridge contrast in solid regions where local subtraction fails.
    const u = occupancy[i] - .5;
    const a = clip((area[i]-lo)/span + .55*u);
    const weight = .7 - .55*Math.min(1, 2*Math.abs(u))**2;
    area[i] = valid[i] ? clip(.5 + 1.4*(diff[i] + weight*(a-diff[i]) - .5)) : 0;
  }
  return area;
}

function at(pixels: Uint8Array, start: number, x: number) {
  const left = Math.floor(x), p = start + left;
  return pixels[p] + (x-left)*(pixels[p+1]-pixels[p]);
}

/** Compile the full camera lattice once. The ridge model is piecewise
 * linear at half-band knots, so inspection needs only those exact knots. */
export function prepareAdaptiveSweep(s: Sweep, raster: Raster, width: number, height: number) {
  const { w, h, scale } = raster;
  const { origin, pitch, span, shear, knotStep } = s;
  const m = Math.ceil(span / (2*pitch)), nx = 2*m+1;
  const b = s.lattice.slice(), pad = Math.abs(m*pitch*shear);
  const firstPitch = b[1]-b[0], lastPitch = b.at(-1)!-b.at(-2)!;
  while (b[0] > -pad && b.length < 2049) b.unshift(b[0]-firstPitch);
  while (b.at(-1)! < h-1+pad && b.length < 2049) b.push(b.at(-1)!+lastPitch);
  const ny = b.length-1, n = nx*ny;
  if (n > 65536 || !n) return;
  const grid: ChipGridReadout = {
    status: 'ambiguous', aligned: true, quality: 0,
    reason: 'Tracked local optical pitch with adaptive ridge and area measurements. Repeated symbols can hide subdivisions.',
    geometry: { kind: 'linear', width, height, axis: { x: 0, y: 1 }, origin: { x: origin*scale, y: 0 },
      boundaries: b.map(y => y*scale), transverseSpacing: pitch*scale, domain: 'camera-intersections' },
    rows: [],
  };
  const valid = new Uint8Array(n), starts = new Uint16Array(n), ends = new Uint16Array(n);
  const ridges: Float64Array[] = [];
  const pitches = b.slice(1).map((end,i) => (end-b[i])*scale);
  const minChipPx = Math.min(...pitches);
  const rows = grid.rows;
  for (let j = 0; j < nx; j++) {
    const offset = (j-m)*pitch;
    const ridge = s.ridge(offset);
    ridges.push(ridge);
    const path = [];
    for (let y = 0; y < h-1+knotStep; y += knotStep) {
      const value = y < h ? ridge[y] : ridge[h-1] + (y-h+1)*(ridge[h-1]-ridge[h-2]);
      path.push({ x: (origin-value)*scale, y: y*scale });
    }
    const boundaries = b.map(y => y-offset*shear);
    rows.push({ latticeRow: j, clipped: true, unknownEnds: false, path, pitches, minChipPx,
      sampling: { boundaries, sigma: 0, pathStart: 0, sweepStep: knotStep },
      sourceRange: [boundaries[0], boundaries[ny]], visibleFractions: [], valid: [],
      confidences: Array(ny).fill(0), quality: 0 });
  }
  // Interior tile corners average two adjacent paths. Check their complete
  // knot ranges once and reserve polygon clipping for potential edge tiles.
  const inside = rows.map(row => row.path!.every(p => p.x >= 0 && p.x <= width));
  const margin = Math.abs(pitch*shear);
  let first = ny, last = -1, observed = 0;
  for (let j = 0; j < nx; j++) {
    const row = rows[j], bounds = row.sampling!.boundaries, ridge = ridges[j];
    const c = nx-1-j;
    const interior = inside[j-1] && inside[j] && inside[j+1];
    for (let r = 0; r < ny; r++) {
      const i = r*nx+c, a = bounds[r], z = bounds[r+1];
      let fraction = 1;
      if (!interior || a < margin || z > h-1-margin) {
        const polygon = chipGridSourceCellFootprint(grid, rows, j, r, false)!;
        const area = polygonArea(polygon);
        fraction = area > 0 ? clip(polygonArea(clipChipGridFootprint(polygon, width, height))/area) : 0;
        if (Math.abs(fraction-.5) < 1e-10) fraction = .5;
      }
      if (fraction > 0) { first = Math.min(first,r); last = Math.max(last,r); }
      row.visibleFractions!.push(fraction);
      const start = Math.ceil(.75*a+.25*z), end = Math.floor(.25*a+.75*z);
      if (fraction > .5 && start >= 0 && end < h && end >= start) {
        let count = 0;
        for (let y = start; y <= end; y++) {
          const x = origin-ridge[y];
          if (x >= pitch*.5 && x+pitch*.5 < w-1) count++;
        }
        if (count*2 >= end-start+1) {
          valid[i] = 1; starts[i] = start; ends[i] = end; observed++;
        }
      }
      row.valid!.push(!!valid[i]);
    }
  }
  if (!observed) return;
  // Trim only fully invisible edges, preserving partial cells as unknown.
  grid.rows = rows.filter(row => row.visibleFractions!.some(f => f > 0));
  if (first || last < ny-1) {
    grid.geometry!.boundaries = grid.geometry!.boundaries!.slice(first,last+2);
    for (const row of grid.rows) {
      row.sampling!.boundaries = row.sampling!.boundaries.slice(first,last+2);
      row.sourceRange = [row.sampling!.boundaries[0], row.sampling!.boundaries.at(-1)!];
      row.pitches = row.pitches.slice(first,last+1);
      row.minChipPx = Math.min(...row.pitches);
      row.valid = row.valid!.slice(first,last+1);
      row.visibleFractions = row.visibleFractions!.slice(first,last+1);
      row.confidences.length = last-first+1;
    }
  }
  const layout = cameraOrientedGrid(grid, scale);
  const diff = new Float32Array(n), area = new Float32Array(n);
  return (pixels: Uint8Array) => {
    for (let j = 0; j < nx; j++) {
      const ridge = ridges[j];
      for (let i = nx-1-j; i < n; i += nx) {
        if (!valid[i]) continue;
        let core = 0, inner = 0, outer = 0, side = 0, count = 0;
        for (let y = starts[i]; y <= ends[i]; y++) {
          const x = origin-ridge[y], p = y*w;
          if (x < pitch*.5 || x+pitch*.5 >= w-1) continue;
          core += at(pixels,p,x);
          inner += at(pixels,p,x-.16*pitch) + at(pixels,p,x+.16*pitch);
          outer += at(pixels,p,x-.33*pitch) + at(pixels,p,x+.33*pitch);
          side += at(pixels,p,x-.5*pitch) + at(pixels,p,x+.5*pitch);
          count++;
        }
        area[i] = (core+inner+outer)/(5*count);
        diff[i] = ((2*core+inner)*.25-side*.5)/count;
      }
    }
    const result = blend(diff, area, valid, nx, ny);
    return measureCameraGrid(layout, grid.rows.map(row => {
      const c = nx-1-row.latticeRow!;
      const confidences = new Array<number>(last-first+1);
      let separation = 0, count = 0;
      for (let r = first; r <= last; r++) {
        const i = r*nx+c;
        confidences[r-first] = result[i];
        if (valid[i]) { separation += Math.abs(2*result[i]-1); count++; }
      }
      return { confidences, quality: count ? separation/count : 0 };
    }));
  };
}
