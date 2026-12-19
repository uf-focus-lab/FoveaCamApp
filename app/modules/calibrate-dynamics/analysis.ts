// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { DynamicsFrame, DynamicsRaster } from "./types";

export type Axis = "x" | "y";
export type Spot = {
  x: number;
  y: number;
  peak: number;
  rejection?: "saturated" | "edge";
  /** Brightness-weighted second moments about the centroid, px². */
  sxx?: number;
  syy?: number;
  sxy?: number;
};

export interface Measurement {
  hz: number;
  dutyPct: number;
  axis: Axis;
  reverse: boolean;
  voltageAxis: Axis;
  reference: { firstUs: number; zeroPx: number; pxPerVolt: number } | null;
}

// Connect adjacent Bayer blocks so a monochromatic LED forms one region.
// Centroids and clipping still use the original sensor samples.
export function detectSpots({ width, height, max, pixels }: DynamicsRaster, thresholdPct: number, minPixels = 3): Spot[] {
  const cols = Math.ceil(width / 2), rows = Math.ceil(height / 2);
  const mask = new Uint8Array(cols * rows);
  const threshold = Math.max(1, max * thresholdPct / 100);
  for (let y = 0; y < height; y++) {
    const row = (y >> 1) * cols;
    for (let x = 0; x < width; x++) {
      if (pixels[y * width + x] >= threshold) mask[row + (x >> 1)] = 1;
    }
  }
  const queue = new Int32Array(mask.length);
  const spots: Spot[] = [];
  for (let seed = 0; seed < mask.length; seed++) {
    if (!mask[seed]) continue;
    let end = 1, sum = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, peak = 0, count = 0;
    let edge = false;
    queue[0] = seed;
    mask[seed] = 0;
    for (let i = 0; i < end; i++) {
      const k = queue[i], u = k % cols, v = Math.floor(k / cols);
      for (let y = Math.max(0, v - 1); y <= Math.min(rows - 1, v + 1); y++) {
        for (let x = Math.max(0, u - 1); x <= Math.min(cols - 1, u + 1); x++) {
          const n = y * cols + x;
          if (!mask[n]) continue;
          mask[n] = 0;
          queue[end++] = n;
        }
      }
      for (let y = v * 2; y < Math.min(v * 2 + 2, height); y++) {
        for (let x = u * 2; x < Math.min(u * 2 + 2, width); x++) {
          const value = pixels[y * width + x];
          if (value < threshold) continue;
          if (!x || !y || x === width - 1 || y === height - 1) edge = true;
          peak = Math.max(peak, value);
          const weight = value - threshold + 1;
          sx += x * weight;
          sy += y * weight;
          sxx += x * x * weight;
          syy += y * y * weight;
          sxy += x * y * weight;
          sum += weight;
          count++;
        }
      }
    }
    if (count < minPixels) continue;
    const mx = sx / sum, my = sy / sum;
    spots.push({ x: mx, y: my, peak, rejection: edge ? "edge" : peak === max ? "saturated" : undefined,
      sxx: sxx / sum - mx * mx, syy: syy / sum - my * my, sxy: sxy / sum - mx * my });
    if (spots.length > 512) break;
  }
  return spots;
}

type Knot = DynamicsFrame["command"][number];

export function voltage(knots: Knot[], time: number, axis: Axis): number | null {
  if (!knots.length || time < knots[0].us || time > knots.at(-1)!.us) return null;
  let lo = 0, hi = knots.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (knots[mid].us < time) lo = mid;
    else hi = mid;
  }
  const a = knots[lo], b = knots[hi];
  return a.us === b.us ? a[axis] : a[axis] + (b[axis] - a[axis]) * (time - a.us) / (b.us - a.us);
}

function span(values: number[]) {
  return values.length ? Math.max(...values) - Math.min(...values) : 0;
}

export function dominantAxis(points: {x: number; y: number}[]): Axis {
  return span(points.map(k => k.y)) > span(points.map(k => k.x)) ? "y" : "x";
}

export function exposureKnots(frame: DynamicsFrame) {
  const middle = frame.command.filter(k => k.us > 0 && k.us < frame.durationUs);
  const at = (us: number) => {
    const x = voltage(frame.command, us, "x"), y = voltage(frame.command, us, "y");
    return x === null || y === null ? [] : [{ us, x, y }];
  };
  return [...at(0), ...middle, ...at(frame.durationUs)];
}

function singleSweep(frame: DynamicsFrame, axis: Axis) {
  const knots = exposureKnots(frame);
  const along = knots.map(k => k[axis]), cross = knots.map(k => k[axis === "x" ? "y" : "x"]);
  const travel = span(along);
  const length = along.slice(1).reduce((sum, x, i) => sum + Math.abs(x - along[i]), 0);
  return travel > 0.001 && length < 1.02 * travel && span(cross) < 0.2 * travel;
}

type Sample = Spot & {
  positionPx: number;
  us: number | null;
  spacingPx: number | null;
  speedMidpointUs: number | null;
  speedPxMs: number | null;
};
type Fit = { delayUs: number; rmsPx: number; modelPx: number[]; residualPx: number[] };

function fitDelay(samples: Sample[], frame: DynamicsFrame, settings: Measurement, pitch: number): Fit | null {
  const { zeroPx, pxPerVolt } = settings.reference!;
  const maxUs = Math.min(frame.durationUs / 2, samples[0].us! - frame.command[0].us);
  const model = (sample: Sample, delayUs: number) => {
    const v = voltage(frame.command, sample.us! - delayUs, settings.voltageAxis);
    return v === null ? NaN : zeroPx + pxPerVolt * v;
  };
  const cost = (delayUs: number) => samples.reduce((sum, s) =>
    sum + (model(s, delayUs) - s.positionPx) ** 2, 0) / samples.length;
  const steps = 250;
  const step = maxUs / steps;
  if (!(step > 0)) return null;
  const mse = Array.from({ length: steps + 1 }, (_, i) => cost(i * step));
  const best = mse.indexOf(Math.min(...mse));
  if (best < 0 || best === steps) return null;
  const alternative = mse.some((value, i) =>
    Math.abs(i - best) * step > 0.5e6 / settings.hz && value <= mse[best] + 0.25);
  if (alternative || mse[best] > Math.min(2, pitch * 0.2) ** 2) return null;
  let delayUs = Math.round(best * step);
  for (let t = Math.max(0, Math.floor((best - 1) * step)); t <= (best + 1) * step; t++) {
    if (cost(t) < cost(delayUs)) delayUs = t;
  }
  const modelPx = samples.map(s => model(s, delayUs));
  return { delayUs, rmsPx: Math.sqrt(cost(delayUs)), modelPx,
    residualPx: samples.map((s, i) => s.positionPx - modelPx[i]) };
}

export function measure(spots: Spot[], frame: DynamicsFrame, settings: Measurement) {
  const { hz, axis, reverse, voltageAxis, reference, dutyPct } = settings;
  const stepUs = 1e6 / hz;
  const sign = reverse ? -1 : 1;
  const ordered = spots.filter(p => !p.rejection).sort((a, b) => sign * (a[axis] - b[axis]));
  const samples: Sample[] = ordered.map((p, i) => ({
    ...p, positionPx: p[axis], us: null,
    spacingPx: i ? p[axis] - ordered[i - 1][axis] : null, speedMidpointUs: null, speedPxMs: null,
  }));
  const result = (reason: string, fit: Fit | null = null) => ({ samples, reason, fit });
  if (spots.length > 512) return result("Too many regions. Raise the threshold.");
  if (spots.length !== ordered.length) return result("Clipped or saturated spots");
  if (samples.length < 4) return result("Need four isolated spots");
  if (!singleSweep(frame, voltageAxis)) return result("Select a single-axis sweep");
  const cross = axis === "x" ? "y" : "x";
  const gaps = samples.slice(1).map(s => Math.abs(s.spacingPx!)).sort((a, b) => a - b);
  const pitch = gaps[Math.floor(gaps.length / 2)];
  const travel = span(samples.map(p => p[axis]));
  if (!pitch || span(samples.map(p => p[cross])) > travel * 0.25) return result("Check the trace axis");
  const first = samples[0], last = samples.at(-1)!;
  const slope = (last[cross] - first[cross]) / (last[axis] - first[axis]);
  if (samples.some(p => Math.abs(p[cross] - first[cross] - slope * (p[axis] - first[axis])) > Math.max(2, pitch * 0.2)))
    return result("Spots do not form a single trace");
  if (gaps[0] < pitch * 0.5 || gaps.at(-1)! > pitch * 1.65)
    return result("Ambiguous spacing or a missing pulse");
  const periods = frame.durationUs / stepUs;
  if (samples.length < Math.floor(periods) || samples.length > Math.ceil(periods))
    return result("Pulse count differs from PWM timing");

  if (reference) {
    const half = stepUs * dutyPct / 200;
    if (reference.firstUs < half || reference.firstUs > stepUs - half ||
        reference.firstUs + (samples.length - 1) * stepUs + half > frame.durationUs ||
        reference.firstUs + samples.length * stepUs - half < frame.durationUs)
      return result("Pulse timing cuts an exposure edge");
  }
  samples.forEach((s, i) => {
    s.us = (reference?.firstUs ?? 0) + i * stepUs;
    if (s.spacingPx !== null) {
      s.speedMidpointUs = (samples[i - 1].us! + s.us) / 2;
      s.speedPxMs = 1000 * s.spacingPx / stepUs;
    }
  });
  if (!reference) return result("Free PWM · relative timing only");
  if (!reference.pxPerVolt) return result("Enter a signed pixel scale");
  const fit = fitDelay(samples, frame, settings, pitch);
  return fit ? result("", fit) : result("Delay unresolved. Check timing and scale.");
}

type Spread = { x: number; y: number; sxx: number; syy: number; sxy: number };

/** A measurement and its light: the brightest pixel and how many sit at full scale. */
export type SpreadResult = ({ spread: Spread; invalid?: undefined } | { spread?: undefined; invalid: string }) &
  { peak?: number; saturatedPx?: number; background?: number; sums?: MomentSums };
/** Light-weighted pixel sums a spread is made of; sums of exposures that
 *  together cover a whole period add up to that period's. */
export type MomentSums = { sum: number; sx: number; sy: number; sxx: number; syy: number; sxy: number };
export function spreadOfSums(parts: MomentSums[]) {
  const t = parts.reduce((a, b) => ({ sum: a.sum + b.sum, sx: a.sx + b.sx, sy: a.sy + b.sy, sxx: a.sxx + b.sxx, syy: a.syy + b.syy,
    sxy: a.sxy + b.sxy }));
  if (!(t.sum > 0)) return null;
  const mx = t.sx / t.sum, my = t.sy / t.sum;
  return { x: mx, y: my, sxx: t.sxx / t.sum - mx * mx, syy: t.syy / t.sum - my * my, sxy: t.sxy / t.sum - mx * my };
}
/** Pixels at full scale a spread measurement tolerates: hot pixels, not a clipped trail. */
export const SATURATED_PX = 3;
export const SATURATED = "Saturated";
/** Pixel bounds, inclusive. */
export type Window = { x0: number; y0: number; x1: number; y1: number };

/** A pixel this many noise floors up and this many times its brightest
 *  neighbour's light is a hot pixel, not light. */
const HOT_PIXEL_SIGMAS = 8, HOT_PIXEL_RATIO = 4;
/** Noise floors that mark light in a band, and the reach around it counted. */
const BAND_LIT_SIGMAS = 4, BAND_SUPPORT_PX = 20;
/** Pixels of background strip read around a band. */
export const BAND_STRIP_PX = 8;

/** Moments of the light inside `box` above a background read from a strip
 *  just outside it: every pixel within a halo's reach of light four noise
 *  floors up, at its level. A dot's halo then weighs the same wherever it
 *  falls, so the spread of a trail is the spread of its pulses plus the
 *  still dot's, both read this way. */
export function bandSpread({ width, height, max, pixels }: DynamicsRaster, box: Window, strip = BAND_STRIP_PX): SpreadResult {
  const x0 = Math.floor(box.x0), y0 = Math.floor(box.y0), x1 = Math.ceil(box.x1), y1 = Math.ceil(box.y1);
  if (x0 - strip < 0 || y0 - strip < 0 || x1 + strip >= width || y1 + strip >= height)
    return { invalid: "Light runs past the frame" };
  const border: number[] = [];
  for (let y = y0 - strip; y <= y1 + strip; y++) for (let x = x0 - strip; x <= x1 + strip; x++)
    if (y < y0 || y > y1 || x < x0 || x > x1) border.push(pixels[y * width + x]);
  border.sort((a, b) => a - b);
  const background = border[border.length >> 1];
  const deviations = border.map(v => Math.abs(v - background)).sort((a, b) => a - b);
  const noise = Math.max(1, 1.4826 * deviations[deviations.length >> 1]);
  const w0 = x1 - x0 + 1, h0 = y1 - y0 + 1, lit = new Uint8Array(w0 * h0);
  const hot = (i: number) => pixels[i] - background > HOT_PIXEL_SIGMAS * noise &&
    pixels[i] - background > HOT_PIXEL_RATIO * Math.max(0, Math.max(pixels[i - 1], pixels[i + 1], pixels[i - width], pixels[i + width]) - background);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = y * width + x;
    if (pixels[i] - background >= BAND_LIT_SIGMAS * noise && !hot(i)) lit[(y - y0) * w0 + (x - x0)] = 1;
  }
  // Every pixel near light counts, at its level above the background: the
  // halo far past any threshold weighs the same for every dot.
  const support = dilate(dilate(lit, w0, h0, BAND_SUPPORT_PX, 1), w0, h0, BAND_SUPPORT_PX, w0);
  let peak = background, saturatedPx = 0, sum = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = y * width + x, value = pixels[i];
    if (!support[(y - y0) * w0 + (x - x0)] || hot(i)) continue;
    if (value > peak) peak = value;
    if (value >= max) saturatedPx++;
    const w = value - background;
    sum += w; sx += w * x; sy += w * y; sxx += w * x * x; syy += w * y * y; sxy += w * x * y;
  }
  if (saturatedPx > SATURATED_PX) return { invalid: SATURATED, peak, saturatedPx, background };
  if (!(sum > 0)) return { invalid: "No light in the band", peak, saturatedPx, background };
  const mx = sx / sum, my = sy / sum;
  return { spread: { x: mx, y: my, sxx: sxx / sum - mx * mx, syy: syy / sum - my * my, sxy: sxy / sum - mx * my }, peak, saturatedPx,
    background, sums: { sum, sx, sy, sxx, syy, sxy } };
}

/** Centroid and covariance of the lit pixels, weighted by brightness above threshold: a
 *  long exposure of a sinusoid of amplitude A gives a variance of A²/2 along
 *  its direction. Null when nothing is lit or the light touches the edge. */
export function spread(raster: DynamicsRaster, thresholdPct: number): SpreadResult {
  return windowSpread(raster, { x0: 0, y0: 0, x1: raster.width - 1, y1: raster.height - 1 }, thresholdPct);
}

/** Noise floors above the window's background that count as lit. */
const LIT_SIGMAS = 6;

/** `spread` of the light inside `window` alone, above the window's own
 *  background: the median of its border, with the border's spread as the
 *  noise. Light on the border means the trail runs past it. */
/** Pixels around the lit ones a spread also weighs, so a dot's tails count
 *  the same whether it stands alone or overlaps others. */
export const TAIL_PX = 3;

export function windowSpread({ width, height, max, pixels }: DynamicsRaster, window: Window, thresholdPct: number,
                             tailPx = TAIL_PX): SpreadResult {
  const x0 = Math.max(0, Math.floor(window.x0)), y0 = Math.max(0, Math.floor(window.y0));
  const x1 = Math.min(width - 1, Math.ceil(window.x1)), y1 = Math.min(height - 1, Math.ceil(window.y1));
  const border: number[] = [];
  for (let x = x0; x <= x1; x++) border.push(pixels[y0 * width + x], pixels[y1 * width + x]);
  for (let y = y0 + 1; y < y1; y++) border.push(pixels[y * width + x0], pixels[y * width + x1]);
  border.sort((a, b) => a - b);
  const background = border[border.length >> 1];
  const deviations = border.map(v => Math.abs(v - background)).sort((a, b) => a - b);
  const noise = 1.4826 * deviations[deviations.length >> 1];
  let peak = background, saturatedPx = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const value = pixels[y * width + x];
    if (value > peak) peak = value;
    if (value >= max) saturatedPx++;
  }
  // A clipped trail under-weights its brightest part: never measure one.
  if (saturatedPx > SATURATED_PX) return { invalid: SATURATED, peak, saturatedPx, background };
  const threshold = background + Math.max(1, LIT_SIGMAS * noise, (max - background) * thresholdPct / 100);
  const w0 = x1 - x0 + 1, h0 = y1 - y0 + 1;
  const lit = new Uint8Array(w0 * h0);
  let any = false;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (pixels[y * width + x] < threshold) continue;
      if (x === x0 || y === y0 || x === x1 || y === y1)
        return { invalid: !x || !y || x === width - 1 || y === height - 1 ? "Light touches the frame edge" : "Light runs past the ring window",
          peak, saturatedPx, background };
      lit[(y - y0) * w0 + (x - x0)] = 1;
      any = true;
    }
  }
  // Every pixel within tailPx of a lit one weighs its level above the
  // background: the moments are then linear in the light, tails included.
  const support = dilate(dilate(lit, w0, h0, tailPx, 1), w0, h0, tailPx, w0);
  let sum = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (!support[(y - y0) * w0 + (x - x0)]) continue;
      const w = pixels[y * width + x] - background;
      sum += w; sx += w * x; sy += w * y; sxx += w * x * x; syy += w * y * y; sxy += w * x * y;
    }
  }
  if (!any || !(sum > 0) || peak < threshold) return { invalid: "No light in the ring exposure", peak, saturatedPx, background };
  const mx = sx / sum, my = sy / sum;
  return { spread: { x: mx, y: my, sxx: sxx / sum - mx * mx, syy: syy / sum - my * my, sxy: sxy / sum - mx * my }, peak, saturatedPx, background,
    sums: { sum, sx, sy, sxx, syy, sxy } };
}

/** One-axis dilation of a mask: `stride` 1 along rows, the row width along columns. */
function dilate(mask: Uint8Array, width: number, height: number, radius: number, stride: number) {
  const out = new Uint8Array(mask.length);
  const lines = stride === 1 ? height : width, length = stride === 1 ? width : height;
  for (let line = 0; line < lines; line++) {
    const base = stride === 1 ? line * width : line;
    let last = -Infinity;
    for (let i = 0; i < length; i++) if (mask[base + i * stride]) last = i;
      else if (i - last <= radius) out[base + i * stride] = 1;
    let next = Infinity;
    for (let i = length - 1; i >= 0; i--) {
      if (mask[base + i * stride]) { next = i; out[base + i * stride] = 1; }
      else if (next - i <= radius) out[base + i * stride] = 1;
    }
  }
  return out;
}
