// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { StereoObservation } from "./contract";

export type StereoStrip = { width: number; height: number; left: ArrayBuffer; right: ArrayBuffer;
  minScore?: number; strip?: boolean; ring?: boolean; correlationOnly?: boolean };

export const stripVerticalRangePx = 120;

function luminance(data: ArrayBuffer, width: number, height: number, scale: number) {
  const src = new Uint8Array(data);
  const stride = Math.floor(width / scale);
  const out = new Uint8Array(stride * Math.floor(height / scale));
  let k = 0;
  for (let y = 0; y + scale <= height; y += scale) {
    for (let x = 0; x + scale <= width; x += scale) {
      let sum = 0;
      for (let row = y; row < y + scale; ++row) {
        const start = 4 * (row * width + x);
        for (let i = start; i < start + 4 * scale; i += 4)
          sum += src[i] + 2 * src[i + 1] + src[i + 2];
      }
      out[k++] = sum / (4 * scale * scale);
    }
  }
  return out;
}

// A blinking point can leave a short chain of highlights. Measure the whole
// exposure rather than correlating one pulse with a different pulse.
function brightPoint(coarse: Uint8Array, data: ArrayBuffer, width: number, height: number, scale: number) {
  let sum = 0, squares = 0, peak = 0;
  for (const v of coarse) {
    sum += v;
    squares += v * v;
    peak = Math.max(peak, v);
  }
  const mean = sum / coarse.length;
  const deviation = Math.sqrt(squares / coarse.length - mean * mean);
  if (peak - mean < Math.max(48, 8 * deviation)) return undefined;

  const threshold = mean + 0.4 * (peak - mean);
  const stride = Math.floor(width / scale);
  let x0 = width, y0 = height, x1 = 0, y1 = 0;
  for (let i = 0; i < coarse.length; i++) if (coarse[i] >= threshold) {
    const x = i % stride * scale, y = Math.floor(i / stride) * scale;
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x + scale);
    y1 = Math.max(y1, y + scale);
  }
  if (Math.max(x1 - x0, y1 - y0) > height / 2) return null;
  const src = new Uint8Array(data);
  const columns = new Uint8Array(x1 - x0 + 2 * scale);
  let flux = 0, sx = 0, sy = 0, lastRow = -1;
  for (let y = Math.max(0, y0 - scale); y < Math.min(height, y1 + scale); y++) {
    for (let x = Math.max(0, x0 - scale); x < Math.min(width, x1 + scale); x++) {
      const i = 4 * (y * width + x);
      const value = (src[i] + 2 * src[i + 1] + src[i + 2]) / 4;
      if (value < threshold) continue;
      if (lastRow >= 0 && y - lastRow > 2 * scale) return null;
      lastRow = y;
      columns[x - x0 + scale] = 1;
      const weight = value - mean;
      flux += weight;
      sx += weight * x;
      sy += weight * y;
    }
  }
  let lastColumn = -1;
  for (let x = 0; x < columns.length; x++) if (columns[x]) {
    if (lastColumn >= 0 && x - lastColumn > 2 * scale) return null;
    lastColumn = x;
  }
  return { x: sx / flux, y: sy / flux, flux };
}

// The wide camera aims between the eyes. A near object can lie outside a
// center crop in both images, so center the match on the midpoint of the pair.
function score(left: Uint8Array | Int16Array, right: Uint8Array | Int16Array, width: number, height: number,
               dx: number, dy: number, rx: number, ry: number, step: number) {
  let a = 0, b = 0, aa = 0, bb = 0, ab = 0, count = 0;
  const x0 = Math.floor((width + dx) / 2), y0 = Math.floor((height + dy) / 2);
  if (Math.min(x0, x0 - dx, width - x0, width - x0 + dx) < rx ||
      Math.min(y0, y0 - dy, height - y0, height - y0 + dy) < ry) return -1;
  const offset = dy * width + dx;
  for (let y = y0 - ry; y < y0 + ry; y += step) {
    const row = y * width;
    for (let x = x0 - rx; x < x0 + rx; x += step) {
      const l = left[row + x], r = right[row + x - offset];
      a += l; b += r; aa += l * l; bb += r * r; ab += l * r;
      count++;
    }
  }
  const va = aa - a * a / count, vb = bb - b * b / count;
  if (Math.min(va, vb) < 9 * count) return -1;
  return Math.min(1, (ab - a * b / count) / Math.sqrt(va * vb));
}

function verticalGradient(source: Uint8Array, width: number) {
  const out = new Int16Array(source.length);
  // Adjacent block averages suppress the scan carrier before comparing the
  // vertical gradients of the printed detail in the two images.
  for (let i = width; i < source.length - width; i++) out[i] = source[i + width] - source[i - width];
  return out;
}

function stripCorrelation(l: Int16Array, r: Int16Array, width: number, height: number, dx: number, dy: number,
                          step: number) {
  const marginX = Math.floor(width / 5), marginY = 2;
  const x0 = Math.max(marginX, marginX + dx), x1 = Math.min(width - marginX, width - marginX + dx);
  const y0 = Math.max(marginY, marginY + dy), y1 = Math.min(height - marginY, height - marginY + dy);
  const offset = dy * width + dx;
  let cross = 0, aa = 0, bb = 0, count = 0;
  for (let y = y0; y < y1; y += step) {
    const row = y * width;
    for (let x = x0; x < x1; x += step) {
      const a = l[row + x], b = r[row + x - offset];
      cross += a * b;
      aa += a * a;
      bb += b * b;
      count++;
    }
  }
  return { cross, score: Math.min(aa, bb) >= 9 * count && count ? cross / Math.sqrt(aa * bb) : -1 };
}

function matchStrip(pair: StereoStrip): StereoObservation["match"] {
  const { width, height, minScore = .7 } = pair;
  const scale = width >= 480 ? 8 : 4;
  const make = (step: number) => {
    const w = Math.floor(width / step), h = Math.floor(height / step);
    return { w, h, l: verticalGradient(luminance(pair.left, width, height, step), w),
      r: verticalGradient(luminance(pair.right, width, height, step), w) };
  };
  const { w, h, l, r } = make(scale);
  if (w < 24 || h < 24) return null;
  const maxX = Math.floor(w / 2), maxY = Math.min(Math.floor(stripVerticalRangePx / scale), Math.floor(h / 3));
  let peak = 0, x = 0, y = 0;
  const columns = 2 * maxX + 1;
  const scores = new Float32Array(columns * (2 * maxY + 1));
  for (let dy = -maxY; dy <= maxY; dy++) for (let dx = -maxX; dx <= maxX; dx++) {
    const { cross } = stripCorrelation(l, r, w, h, dx, dy, 2);
    scores[(dy + maxY) * columns + dx + maxX] = cross;
    if (cross > peak) { peak = cross; x = dx; y = dy; }
  }
  if (!peak || scores.some((v, i) => v > peak * .86 &&
      (Math.abs(i % columns - maxX - x) > 2 || Math.abs(Math.floor(i / columns) - maxY - y) > 2))) return null;
  const refine = scale / 4;
  const fine = make(refine);
  let best = { dx: 0, dy: 0, score: -1 }, bestCross = 0;
  for (let dy = y * 4 - 4; dy <= y * 4 + 4; dy++) for (let dx = x * 4 - 4; dx <= x * 4 + 4; dx++) {
    if (Math.abs(dy * refine) > stripVerticalRangePx || Math.abs(dx * refine) > width / 2) continue;
    const { cross, score } = stripCorrelation(fine.l, fine.r, fine.w, fine.h, dx, dy, 4);
    if (cross > bestCross) {
      bestCross = cross;
      best = { dx: dx * refine, dy: dy * refine, score };
    }
  }
  return best.score >= minScore ? best : null;
}

function ringSupport(data: ArrayBuffer, width: number, height: number, scale: number) {
  const pixels = new Uint8Array(data);
  const w = Math.floor(width / scale), h = Math.floor(height / scale);
  if (pixels.length !== width * height * 4 || !w || !h) return;
  const histogram = new Uint32Array(256);
  let samples = 0;
  for (let i = 0; i < pixels.length; i += 44) {
    histogram[(pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) >> 2]++;
    samples++;
  }
  function percentile(fraction: number) {
    let count = 0;
    for (let i = 0; i < histogram.length; i++) {
      count += histogram[i];
      if (count >= fraction * samples) return i;
    }
    return 255;
  }
  const background = percentile(.98), peak = percentile(.9998);
  if (peak - background < 16) return;
  const threshold = 4 * (background + .45 * (peak - background));
  const values = new Float32Array(w * h);
  const step = scale >= 4 ? 2 : 1;
  for (let y = 0; y < h * scale; y += step) {
    const row = Math.floor(y / scale) * w;
    for (let x = 0, i = y * width * 4; x < w * scale; x += step, i += 4 * step) {
      if (pixels[i] + 2 * pixels[i + 1] + pixels[i + 2] >= threshold) values[row + Math.floor(x / scale)] = 1;
    }
  }
  let count = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
  for (let i = 0; i < values.length; i++) if (values[i]) {
    const x = i % w, y = Math.floor(i / w);
    count++;
    sx += x; sy += y; xx += x * x; yy += y * y; xy += x * y;
  }
  if (count < 8 || count > values.length / 2) return;
  const vx = xx / count - (sx / count) ** 2, vy = yy / count - (sy / count) ** 2;
  const spread = Math.hypot(vx - vy, 2 * (xy / count - sx * sy / count ** 2));
  const major = Math.sqrt((vx + vy + spread) / 2);
  const minor = Math.sqrt(Math.max(0, (vx + vy - spread) / 2));
  // A single highlight or a thin strip does not describe the 2D ring.
  if (minor < Math.max(1.5, .22 * major)) return;
  return { w, h, values, major };
}

function blurRing({ w, h, values }: NonNullable<ReturnType<typeof ringSupport>>, radius: number) {
  let result = values;
  // Two box passes taper the support around each pulse. Their width
  // grows with ring size so pulse phase is not a registration feature.
  for (let pass = 0; pass < 2; pass++) {
    const horizontal = new Float32Array(values.length);
    const vertical = new Float32Array(values.length);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = 0;
      for (let x = -radius; x < w; x++) {
        if (x + radius < w) sum += result[row + x + radius];
        if (x - radius > 0) sum -= result[row + x - radius - 1];
        if (x >= 0) horizontal[row + x] = sum;
      }
    }
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let y = -radius; y < h; y++) {
        if (y + radius < h) sum += horizontal[(y + radius) * w + x];
        if (y - radius > 0) sum -= horizontal[(y - radius - 1) * w + x];
        if (y >= 0) vertical[y * w + x] = sum;
      }
    }
    result = vertical;
  }
  return result;
}

function matchRing({ width, height, left, right, minScore = .7 }: StereoStrip): StereoObservation["match"] {
  const fine = Math.max(1, Math.ceil(width / 300), Math.ceil(height / 225));
  const factor = Math.min(6, Math.max(3, Math.floor(Math.min(width, height) / (20 * fine))));
  const coarse = fine * factor;
  const fineLeft = ringSupport(left, width, height, fine), fineRight = ringSupport(right, width, height, fine);
  if (!fineLeft || !fineRight) return null;
  function coarseSupport(support: NonNullable<typeof fineLeft>) {
    const w = Math.floor(support.w / factor), h = Math.floor(support.h / factor);
    const values = new Float32Array(w * h);
    for (let y = 0; y < h * factor; y++) for (let x = 0; x < w * factor; x++) {
      if (support.values[y * support.w + x]) values[Math.floor(y / factor) * w + Math.floor(x / factor)] = 1;
    }
    return { w, h, values, major: support.major / factor };
  }
  function correlation(l: NonNullable<typeof fineLeft>, r: NonNullable<typeof fineRight>, scale: number) {
    const { w, h } = l;
    const radius = Math.max(1, Math.round(.20 * (l.major + r.major) / 2));
    const a = blurRing(l, radius), b = blurRing(r, radius);
    const points: { x: number; y: number; value: number }[] = [];
    let aa = 0, bb = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i]) points.push({ x: i % w, y: Math.floor(i / w), value: a[i] });
      aa += a[i] ** 2;
      bb += b[i] ** 2;
    }
    const energy = Math.sqrt(aa * bb);
    const maxX = Math.floor(width * .72 / scale), maxY = Math.floor(height * .2 / scale);
    const score = (dx: number, dy: number) => {
      let sum = 0;
      for (const p of points) {
        const x = p.x - dx, y = p.y - dy;
        if (x >= 0 && x < w && y >= 0 && y < h) sum += p.value * b[y * w + x];
      }
      // Use the energy of both complete images, including support outside
      // the overlap. Matching only one arc cannot normalize to a full match.
      return sum / energy;
    };
    return { score, maxX, maxY };
  }
  const search = correlation(coarseSupport(fineLeft), coarseSupport(fineRight), coarse);
  if (!search.maxX || !search.maxY) return null;
  const { maxX, maxY } = search;
  const columns = 2 * maxX + 1;
  const scores = new Float32Array(columns * (2 * maxY + 1));
  let peak = 0, x = 0, y = 0;
  for (let dy = -maxY; dy <= maxY; dy++) for (let dx = -maxX; dx <= maxX; dx++) {
    const s = search.score(dx, dy);
    scores[(dy + maxY) * columns + dx + maxX] = s;
    if (s > peak) { peak = s; x = dx; y = dy; }
  }
  if (peak < Math.min(.55, minScore)) return null;
  for (let dy = -maxY; dy <= maxY; dy++) for (let dx = -maxX; dx <= maxX; dx++) {
    const at = (u: number, v: number) => scores[(v + maxY) * columns + u + maxX];
    const score = at(dx, dy);
    if (score <= peak - .06 || Math.hypot(dx - x, dy - y) <= 2) continue;
    let localPeak = true;
    for (let v = Math.max(-maxY, dy - 1); v <= Math.min(maxY, dy + 1); v++)
      for (let u = Math.max(-maxX, dx - 1); u <= Math.min(maxX, dx + 1); u++)
        if (at(u, v) > score) localPeak = false;
    if (localPeak) return null;
  }
  const refine = correlation(fineLeft, fineRight, fine);
  let bx = x * factor, by = y * factor, best = refine.score(bx, by);
  // The coarse peak is already within a few fine blocks. Refine the
  // displacement locally, finishing with adjacent one-block shifts.
  for (const step of [Math.ceil(factor / 2), 1]) {
    const x0 = bx, y0 = by;
    for (let dy = y0 - step; dy <= y0 + step; dy += step)
      for (let dx = x0 - step; dx <= x0 + step; dx += step) {
        if (Math.abs(dx) > refine.maxX || Math.abs(dy) > refine.maxY || dx === x0 && dy === y0) continue;
        const score = refine.score(dx, dy);
        if (score > best) { best = score; bx = dx; by = dy; }
      }
  }
  if (best < minScore) return null;
  const subpixel = (minus: number, plus: number) => {
    const curvature = 2 * best - minus - plus;
    return curvature > 0 ? Math.max(-.5, Math.min(.5, .5 * (plus - minus) / curvature)) : 0;
  };
  const ox = Math.abs(bx) < refine.maxX ? subpixel(refine.score(bx - 1, by), refine.score(bx + 1, by)) : 0;
  const oy = Math.abs(by) < refine.maxY ? subpixel(refine.score(bx, by - 1), refine.score(bx, by + 1)) : 0;
  return { dx: (bx + ox) * fine, dy: (by + oy) * fine, score: best };
}

export function matchStereo(pair: StereoStrip): StereoObservation["match"] {
  if (pair.strip) return matchStrip(pair);
  if (pair.ring) return matchRing(pair);
  const { width, height, minScore = 0.7 } = pair;
  const scale = width >= 960 ? 6 : width >= 480 ? 4 : width >= 112 ? 2 : 1;
  const w = Math.floor(width / scale), h = Math.floor(height / scale);
  const rx = Math.max(4, Math.floor(w / 14)), ry = Math.floor(h / 3);
  if (w < 20 || ry < 4) return null;
  const l = luminance(pair.left, width, height, scale);
  const r = luminance(pair.right, width, height, scale);
  const maxX = Math.floor(w * 0.72), maxY = Math.floor(h * 0.2);
  const a = pair.correlationOnly ? undefined : brightPoint(l, pair.left, width, height, scale);
  const b = pair.correlationOnly ? undefined : brightPoint(r, pair.right, width, height, scale);
  if (a !== undefined || b !== undefined) {
    if (!a || !b || Math.abs(a.x + b.x - width) > rx * scale ||
        Math.abs(a.y + b.y - height) > height / 2) return null;
    const dx = a.x - b.x, dy = a.y - b.y;
    const score = 2 * Math.min(a.flux, b.flux) / (a.flux + b.flux);
    return score >= minScore && Math.abs(dx) <= maxX * scale && Math.abs(dy) <= maxY * scale
      ? { dx, dy, score } : null;
  }
  let peak = -1, x = 0, y = 0;
  const scores = new Float32Array(2 * maxX + 1).fill(-1);
  for (let j = -maxY; j <= maxY; ++j) for (let i = -maxX; i <= maxX; ++i) {
    const s = score(l, r, w, h, i, j, rx, ry, 1);
    scores[i + maxX] = Math.max(scores[i + maxX], s);
    if (s > peak) { peak = s; x = i; y = j; }
  }
  if (peak < Math.min(0.55, minScore) || scores.some((v, i) => Math.abs(i - maxX - x) > 2 && v > peak - 0.08))
    return null;
  const left = luminance(pair.left, width, height, 1);
  const right = luminance(pair.right, width, height, 1);
  const radius = scale;
  let best = { dx: 0, dy: 0, score: -1 };
  for (let dy = y * scale - radius; dy <= y * scale + radius; ++dy)
    for (let dx = x * scale - radius; dx <= x * scale + radius; ++dx) {
      const s = score(left, right, width, height, dx, dy, rx * scale, ry * scale, 2);
      if (s > best.score) best = { dx, dy, score: s };
    }
  return best.score >= minScore ? best : null;
}
