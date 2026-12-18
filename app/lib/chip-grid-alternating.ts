import type { ChipGridReadout, ChipGridRow } from "./chip-grid";
import { cameraOrientedGrid, measureCameraGrid } from "./chip-grid-orientation";

// Alternating frames encode both polarities. The absolute response shows the
// carrier even in an all-zero run. Only the signed response gives the bit.
type Mono = Uint8Array;
type Pair = { on: Mono; off: Mono; w: number; h: number; mayClip: boolean };
type Tracks = { paths: number[][]; pitch: number; slope: number; level: number };
const step = 32; // spacing of successive carrier estimates in camera rows
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];
const clip = (x: number) => Math.min(1, Math.max(0, x));

function band({ on, off, w, h }: Pair, y: number) {
  const line = new Float32Array(w);
  const start = Math.max(0, y - step / 2),
    end = Math.min(h, y + step / 2);
  for (let row = start; row < end; row += 4) {
    for (let x = 0, k = row * w; x < w; x++, k++) {
      const a = on[k],
        b = off[k];
      if (a < 254 && b < 254) line[x] += Math.abs(a - b) / (1 + Math.min(a, b) / 32);
    }
  }
  const n = Math.ceil((end - start) / 4);
  // Smooth across Bayer parity, leaving the peaks of individual emitters.
  for (let x = 0, last = 0; x < w - 1; x++) {
    const mid = line[x];
    line[x] = (last + 2 * mid + line[x + 1]) / (4 * n);
    last = mid;
  }
  return line;
}

function findTracks(pair: Pair): Tracks | undefined {
  const { w, h } = pair;
  const lines = Array.from({ length: Math.ceil((h - 1) / step) + 1 }, (_, j) =>
    band(pair, Math.min(j * step, h - 1)),
  );
  const peaks = lines.map((line) => {
    const p: number[] = [];
    for (let x = 2; x < w - 2; x++) {
      const v = line[x];
      if (v >= 5 && v > line[x - 1] && v >= line[x + 1] && v >= line[x - 2] && v >= line[x + 2]) p.push(x);
    }
    return p;
  });
  const levels = peaks.flatMap((p, i) => p.map((x) => lines[i][x])).sort((a, b) => a - b);
  if (levels.length < 12) return;
  const level = levels[Math.floor(0.9 * levels.length)];
  const gaps: number[] = [];
  const active = peaks.map((p, i) => {
    const a = p.filter((x) => lines[i][x] >= 0.4 * level);
    for (let j = 1; j < a.length; j++) gaps.push(a[j] - a[j - 1]);
    return a;
  });
  if (!gaps.length) return;
  const pitch = median(gaps);
  if (!(pitch >= 5 && pitch < w / 3)) return;
  // Pick a continuous run. A stray bright object may split one interval.
  let seed = 0,
    run: number[] = [];
  for (const [i, p] of active.entries()) {
    let part: number[] = [];
    for (const x of p) {
      if (part.length) {
        const gap = x - part[part.length - 1];
        if (gap < pitch * 0.65) continue;
        if (gap > pitch * 1.35) part = [];
      }
      part.push(x);
      if (part.length > run.length) {
        run = part;
        seed = i;
      }
    }
  }
  if (run.length < 4 || run.length > 512) return;
  const spacing = (run.at(-1)! - run[0]) / (run.length - 1);
  // Follow the common displacement before refining each ridge. A locally
  // clipped emitter cannot drag adjacent tracks off the lattice.
  const paths = run.map(() => new Array<number>(lines.length));
  const shifts: number[] = [];
  for (const dir of [-1, 1]) {
    let shift = 0;
    for (let i = seed; i >= 0 && i < lines.length; i += dir) {
      const line = lines[i];
      const candidates = run.map((_, j) => {
        const center = run[0] + j * spacing + shift;
        const lo = Math.max(1, Math.ceil(center - 0.4 * pitch)),
          hi = Math.min(w - 2, Math.floor(center + 0.4 * pitch));
        let peak = lo;
        for (let k = lo + 1; k <= hi; k++) if (line[k] > line[peak]) peak = k;
        if (lo > hi || line[peak] < 0.25 * level) return NaN;
        let mass = 0,
          moment = 0;
        for (let k = Math.max(0, peak - 2); k <= Math.min(w - 1, peak + 2); k++) {
          mass += line[k];
          moment += k * line[k];
        }
        return moment / mass - (run[0] + j * spacing);
      });
      const measured = candidates.filter(Number.isFinite);
      if (measured.length >= run.length * 0.4) {
        const next = median(measured);
        if (i !== seed) shifts.push(((next - shift) * dir) / step);
        shift = next;
      }
      for (let j = 0; j < run.length; j++) {
        const local = candidates.slice(Math.max(0, j - 2), j + 3).filter(Number.isFinite);
        paths[j][i] = run[0] + j * spacing + (local.length >= 2 ? median(local) : shift);
      }
    }
  }
  if (shifts.length < 2) return;
  return { paths, pitch: spacing, slope: median(shifts), level };
}

function xAt(path: number[], y: number) {
  const u = Math.max(0, Math.min(path.length - 1, y / step)),
    i = Math.floor(u);
  return path[i] + ((path[i + 1] ?? path[i]) - path[i]) * (u - i);
}

// Pool sign crossings in de-sheared coordinates. Do not require transitions
// on a particular rail, a constant scanner speed, or a prescribed row count.
// Measure row tilt independently of the sweep direction. Perspective can
// change the tilt over the image. Maximize agreement of crossings in bands.
function fitTilt(events: { x: number; y: number }[], w: number, h: number, initial: number) {
  const bins = new Float32Array(h + 2 * w);
  const slopes: number[] = [];
  const height = Math.max(128, Math.ceil(h / 5));
  for (let start = 0; start < h; start += height) {
    const local = events.filter((p) => p.y >= start - height * 0.2 && p.y < start + height * 1.2);
    if (local.length < 8) {
      slopes.push(slopes.at(-1) ?? initial);
      continue;
    }
    let best = 0,
      tilt = initial;
    for (let s = -24; s <= 24; s++) {
      const t = initial + s * 0.002;
      bins.fill(0);
      let vote = 0;
      for (const { x, y } of local) {
        const k = Math.round(y + t * x) + w;
        vote += bins[k - 2] + 2 * bins[k - 1] + 3 * bins[k] + 2 * bins[k + 1] + bins[k + 2];
        bins[k]++;
      }
      if (vote > best) {
        best = vote;
        tilt = t;
      }
    }
    slopes.push(tilt);
  }
  return (y: number) => xAt(slopes, step * (y / height - 0.5));
}

function clock({ on, off, w, h }: Pair, { paths, level, slope }: Tracks) {
  const votes = new Uint16Array(h),
    power = new Float32Array(h);
  const events: { x: number; y: number }[] = [];
  for (const path of paths) {
    let sign = 0,
      last = 0;
    for (let y = 0; y < h; y++) {
      const x = Math.round(xAt(path, y));
      if (x < 1 || x >= w - 1) continue;
      const k = y * w + x;
      const v = (on[k - 1] + 2 * on[k] + on[k + 1] - off[k - 1] - 2 * off[k] - off[k + 1]) * 0.25;
      const t = Math.round(y + slope * (x - w / 2));
      if (t >= 0 && t < h) power[t] += Math.min(level, Math.abs(v));
      if (Math.abs(v) < 0.32 * level || Math.min(on[k], off[k]) > level * 1.5) continue;
      const next = Math.sign(v);
      if (sign && sign !== next && y - last < 10) events.push({ x: x - w / 2, y: (y + last) / 2 });
      sign = next;
      last = y;
    }
  }
  if (events.length < 3) return;
  const tilt = fitTilt(events, w, h, slope);
  for (const { x, y } of events) {
    const t = Math.round(y + tilt(y) * x);
    if (t >= 0 && t < h) votes[t]++;
  }
  const edges: number[] = [];
  for (let t = 0; t < h;) {
    if (!votes[t]) {
      t++;
      continue;
    }
    let count = 0,
      pos = 0;
    const start = t;
    while (t < h && t - start <= 7) {
      count += votes[t];
      pos += votes[t] * t;
      t++;
    }
    if (count >= Math.ceil(paths.length * 0.025)) edges.push(pos / count);
  }
  if (edges.length < 3) return;
  const threshold = paths.length * level * 0.3;
  const top = power.findIndex((v) => v > threshold),
    bottom = power.findLastIndex((v) => v > threshold);
  if (top < 0 || bottom - top < 16) return;
  const selected = edges.filter((t) => t > top + 4 && t < bottom - 4);
  if (selected.length < 3) return;
  // Isolated crossings on a static strip can be hundreds of rows apart.
  // Require a plausible local clock, without guessing hidden subdivisions.
  const intervals = selected.slice(1).map((y, i) => y - selected[i]);
  if (Math.min(...intervals) * 4 < median(intervals)) return;
  return { edges: [top, ...selected, bottom + 1], tilt };
}
type Layout = {
  tracks: Tracks;
  edges: number[];
  traces: ChipGridRow[];
  radius: number;
  centers: Int32Array[];
  grid?: ChipGridReadout;
};
function acquire(pair: Pair): Layout | undefined {
  const tracks = findTracks(pair);
  if (!tracks) return;
  const fit = clock(pair, tracks);
  if (!fit || fit.edges.length * tracks.paths.length > 65536) return;
  const { edges, tilt } = fit;
  const { paths, pitch } = tracks;
  const radius = Math.max(1, Math.min(4, Math.floor(0.25 * pitch)));
  const traces = paths
    .map((p, i): ChipGridRow => {
      const boundaries = edges.map((t) => t - tilt(t) * (xAt(p, t) - pair.w / 2));
      const pitches = boundaries.slice(1).map((t, j) => t - boundaries[j]);
      return {
        sampling: { boundaries, sigma: 0, pathStart: 0, sweepStep: step, signedRadius: radius },
        path: p.map((x, j) => ({ x, y: j * step })),
        sourceRange: [boundaries[0], boundaries.at(-1)!],
        pitches,
        minChipPx: Math.min(...pitches),
        quality: 0,
        confidences: [],
        latticeRow: paths.length - 1 - i,
        unknownEnds: true,
      };
    })
    .reverse();
  if (traces.some((row) => row.minChipPx <= 0)) return;
  const centers = paths.map((path) =>
    Int32Array.from({ length: pair.h }, (_, y) => Math.round(xAt(path, y))),
  );
  return { tracks, edges, traces, radius, centers };
}

// A clipped highlight can move a fraction of a pixel between the two
// exposures. Align its unsaturated shoulders at half height before taking
// a signed difference. Never extrapolate a missing flank or a large shift.
function highlightCenter(pixels: Mono, k: number, reach: number) {
  let left = k,
    right = k;
  while (left > k - reach && pixels[left] > 128) left--;
  while (right < k + reach && pixels[right] > 128) right++;
  if (pixels[left] > 128 || pixels[right] > 128) return NaN;
  return (
    (left +
      (128 - pixels[left]) / (pixels[left + 1] - pixels[left]) +
      right -
      (128 - pixels[right]) / (pixels[right - 1] - pixels[right])) *
    0.5
  );
}
function alignHighlight({ on, off, w }: Pair, x: number, y: number, pitch: number) {
  const reach = Math.ceil(pitch * 0.6);
  if (x < reach * 2 || x >= w - 2 * reach) return 0;
  const k = y * w + x;
  for (let u = k - reach; u <= k + reach; u++) {
    if (Math.max(on[u], off[u]) < 254 || Math.min(on[u], off[u]) <= 128) continue;
    const shift = highlightCenter(on, u, reach) - highlightCenter(off, u, reach);
    if (Math.abs(shift) <= pitch * 0.18) return shift * 0.5;
  }
  return 0;
}
function shifted(pixels: Mono, k: number, shift: number) {
  const base = Math.floor(shift),
    frac = shift - base;
  const a = pixels[k + base],
    b = pixels[k + base + 1];
  if (a >= 254 || b >= 254) return NaN;
  return a + frac * (b - a);
}

// Each candidate is a line parallel to the optical ridge. Reject saturated
// exposure samples BEFORE subtraction. Use the cleaner side when a bright
// ambient source grazes a ridge; never fill an unsupported cell with black.
function sampleCell(
  pair: Pair,
  centers: Int32Array,
  lo: number,
  hi: number,
  radius: number,
  pitch: number,
  level: number,
  offsets: Float32Array,
  sums: Float64Array,
  background: Float64Array,
) {
  const { on, off, w, h } = pair;
  let count = 0,
    min = Infinity;
  if (lo < 0 || hi >= h || hi < lo) return NaN;
  if (
    !pair.mayClip &&
    centers[lo] >= radius &&
    centers[lo] < w - radius &&
    centers[hi] >= radius &&
    centers[hi] < w - radius
  ) {
    const length = hi - lo + 1;
    for (let dx = -radius; dx <= radius; dx++) {
      let sum = 0,
        ambient = 0;
      for (let y = lo; y <= hi; y++) {
        const k = y * w + centers[y] + dx;
        sum += on[k] - off[k];
        ambient += Math.min(on[k], off[k]);
      }
      sums[count] = sum / length;
      background[count] = ambient / length;
      min = Math.min(min, background[count++]);
    }
  } else {
    for (let y = lo; y <= hi; y++) {
      offsets[y] = alignHighlight(pair, centers[y], y, pitch);
    }
    for (let dx = -radius; dx <= radius; dx++) {
      let sum = 0,
        ambient = 0,
        used = 0;
      for (let y = lo; y <= hi; y++) {
        const x = centers[y] + dx;
        if (x < 0 || x >= w) continue;
        const k = y * w + x,
          shift = offsets[y];
        const u = shift ? shifted(on, k, shift) : on[k],
          v = shift ? shifted(off, k, -shift) : off[k];
        if (!(u < 254 && v < 254)) continue;
        sum += u - v;
        ambient += Math.min(u, v);
        used++;
      }
      if (used * 2 > hi - lo + 1) {
        sums[count] = sum / used;
        background[count] = ambient / used;
        min = Math.min(min, background[count++]);
      }
    }
  }
  let used = 0;
  for (let k = 0; k < count; k++)
    if (background[k] <= min + 0.4 * level) {
      const value = sums[k];
      let p = used++;
      while (p > 0 && sums[p - 1] > value) {
        sums[p] = sums[p - 1];
        p--;
      }
      sums[p] = value;
    }
  return used >= 2 ? (sums[used >> 1] + sums[(used - 1) >> 1]) * 0.5 : NaN;
}

function measure(pair: Pair, layout: Layout): ChipGridReadout | undefined {
  const { w, h, on, off } = pair;
  const { tracks, edges, traces, radius } = layout;
  const { paths, pitch, slope, level } = tracks;
  const n = edges.length - 1,
    m = paths.length;
  const rows = traces.map((trace) => ({
    ...trace,
    confidences: new Array<number>(n),
    valid: new Array<boolean>(n),
  }));
  const lines = 2 * radius + 1,
    sums = new Float64Array(lines),
    background = new Float64Array(lines);
  const amplitudes = new Float64Array(m);
  let observed = 0,
    energy = 0,
    shoulder = 0;
  const offsets = new Float32Array(h);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const row = rows[m - 1 - j],
        centers = layout.centers[j];
      const a = row.sampling!.boundaries[i],
        b = row.sampling!.boundaries[i + 1];
      const lo = Math.ceil(0.7 * a + 0.3 * b),
        hi = Math.floor(0.3 * a + 0.7 * b);
      const sample = sampleCell(pair, centers, lo, hi, radius, pitch, level, offsets, sums, background);
      const valid = Number.isFinite(sample);
      const value = valid ? sample : 0;
      row.confidences[i] = value;
      row.valid[i] = valid;
      amplitudes[j] = Math.abs(value);
      observed += +valid;
      energy += amplitudes[j];
      const y = Math.round(0.5 * (a + b)),
        x = Math.round(centers[y] + pitch / 2);
      if (y >= 0 && y < h && x >= 0 && x < w) shoulder += Math.abs(on[y * w + x] - off[y * w + x]);
    }
    amplitudes.sort();
    const scale = Math.max(0.25 * level, amplitudes[Math.floor(0.9 * m)]);
    for (const row of rows) row.confidences[i] = clip(0.5 + (0.5 * row.confidences[i]) / scale);
  }
  if (observed < n * m * 0.35 || energy < 0.2 * level * observed || shoulder > energy * 0.85) return;
  let quality = 1,
    totalQuality = 0;
  for (const row of rows) {
    row.quality = row.confidences.reduce((sum, v) => sum + Math.abs(2 * v - 1), 0) / n;
    quality = Math.min(quality, row.quality);
    totalQuality += row.quality;
  }
  // A pair straddling a scanner reset may still have bright carriers, but
  // has no common modulation across most cells. Do not cache that fit.
  if (totalQuality < 0.55 * m) return;
  // Layout identity enables measurement-only worker transport. A change
  // in support must send fresh validity masks along with the geometry.
  const cached = layout.grid;
  if (cached && rows.every((r, j) => r.valid!.every((v, i) => v === cached.traceRows![j].valid![i])))
    return measureCameraGrid(
      cached,
      rows.map(({ confidences, quality }) => ({ confidences, quality })),
    );
  return (layout.grid = cameraOrientedGrid({
    rows,
    aligned: true,
    status: "ambiguous",
    quality,
    reason: "Signed alternating measurements. Repeated symbols can hide clock subdivisions.",
    geometry: {
      kind: "linear",
      width: w,
      height: h,
      axis: { x: slope, y: 1 },
      transverseSpacing: pitch,
      domain: "observed-arcs",
      boundaries: edges,
      origin: { x: w / 2, y: 0 },
    },
  }));
}

export type AlternatingStamp = { seq: number; deviceTimestamp?: number; periodNs: number };
const missing = (reason: string): ChipGridReadout => ({ status: "unresolved", rows: [], quality: 0, reason });

/** Accept ordered, un-subtracted mono exposures from the same camera.
 * The first exposure sets the inverted phase, as in AlternatingStream.
 * Only geometry is reused. Every published value uses the current pair. */
export function createAlternatingReader() {
  let previous: Mono | undefined,
    last: AlternatingStamp | undefined,
    width = 0,
    height = 0;
  let lastHigh = 255,
    normal = false,
    layout: Layout | undefined;
  return (pixels: Mono, w: number, h: number, stamp: AlternatingStamp, high = 255): ChipGridReadout => {
    const mayClip = Math.max(high, lastHigh) >= 254;
    lastHigh = high;
    const period = stamp.periodNs;
    if (!(period > 0 && Number.isFinite(period)) || w * h !== pixels.length || w < 16 || h < 16) {
      previous = undefined;
      last = undefined;
      layout = undefined;
      return missing("Invalid alternating frame or period.");
    }
    if (
      !last ||
      !previous ||
      w !== width ||
      h !== height ||
      last.periodNs !== period ||
      stamp.seq <= last.seq
    ) {
      previous = new Uint8Array(pixels);
      width = w;
      height = h;
      normal = false;
      last = stamp;
      layout = undefined;
      return missing("Waiting for the second alternating exposure.");
    }
    const gap = stamp.seq - last.seq;
    const elapsed =
      stamp.deviceTimestamp !== undefined && last.deviceTimestamp !== undefined
        ? (stamp.deviceTimestamp - last.deviceTimestamp) / period
        : gap;
    const periods = Math.round(elapsed);
    const reliable = periods >= gap && Math.abs(elapsed - periods) <= 0.25;
    if ((reliable ? periods : gap) % 2) normal = !normal;
    last = stamp;
    if (!reliable || periods !== 1) {
      previous.set(pixels);
      layout = undefined;
      return missing("Waiting for adjacent alternating exposures.");
    }
    const pair = { w, h, mayClip, on: normal ? pixels : previous, off: normal ? previous : pixels };
    let grid = layout && measure(pair, layout);
    if (!grid) {
      layout = acquire(pair);
      if (layout) grid = measure(pair, layout);
    }
    previous.set(pixels);
    return grid ?? missing("No supported alternating chip grid.");
  };
}
