// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import type { Pixels } from "@lib/surface/protocol";
import { CHANNELS } from "@lib/surface/stages";
import { normalizeAxisDeg } from "@modules/mirror-link/scan";
import type { RollingField } from "./planner/field";

// Fit the bright ridge in angular coordinates. A wide frame may contain
// other emitters, so require an elongated patch passing near the aim.
export function stripAxis({ data, width, height, format }: Pixels, point: Point2d, field: RollingField) {
  const frame = new Uint8Array(data), channels = CHANNELS[format];
  const cx = Math.round(point.x), cy = Math.round(point.y);
  const radius = 44;
  const x0 = Math.max(0, cx - radius), x1 = Math.min(width, cx + radius);
  const y0 = Math.max(0, cy - radius), y1 = Math.min(height, cy + radius);
  const level = (i: number) => channels === 1 ? frame[i] : Math.max(frame[i], frame[i + 1], frame[i + 2]);
  let sum = 0, peak = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0, i = (y * width + x0) * channels; x < x1; x++, i += channels) {
      const l = level(i);
      sum += l;
      peak = Math.max(peak, l);
    }
  }
  const mean = sum / ((x1 - x0) * (y1 - y0));
  if (peak < 140 || peak - mean < 55) return;
  const cutoff = mean + .65 * (peak - mean);
  let n = 0, sx = 0, sy = 0, xx = 0, xy = 0, yy = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0, i = (y * width + x0) * channels; x < x1; x++, i += channels) {
      if (level(i) < cutoff) continue;
      const u = x - cx, v = y - cy;
      n++;
      sx += u; sy += v;
      xx += u * u; xy += u * v; yy += v * v;
    }
  }
  if (n < 14) return;
  sx /= n; sy /= n;
  xx = xx / n - sx * sx;
  xy = xy / n - sx * sy;
  yy = yy / n - sy * sy;
  const gap = Math.hypot(xx - yy, 2 * xy);
  const major = (xx + yy + gap) / 2, minor = (xx + yy - gap) / 2;
  if (major < 16 || major < 16 * minor || n < .4 * Math.sqrt(12 * major)) return;
  const theta = Math.atan2(2 * xy, xx - yy) / 2;
  const u = Math.cos(theta), v = Math.sin(theta);
  if (Math.abs(sx * v - sy * u) > 12 || Math.abs(sx * u + sy * v) > Math.sqrt(3 * major)) return;
  return angularAxis(theta, { x: cx, y: cy }, field);
}

export function angularAxis(theta: number, { x: cx, y: cy }: Point2d, field: RollingField) {
  const u = Math.cos(theta), v = Math.sin(theta);
  const scale = (f: number, d: number) => f / (f * f + d * d);
  return Math.atan2(v * scale(field.focal.y, cy - field.center.y),
    u * scale(field.focal.x, cx - field.center.x)) * 180 / Math.PI;
}

export class StripOrientation {
  private samples: number[] = [];

  update(angle: number | undefined, current: number) {
    if (angle === undefined) {
      this.samples = [];
      return current;
    }
    this.samples.push(angle);
    if (this.samples.length < 3) return current;
    if (this.samples.length > 3) this.samples.shift();
    // A line has no polarity. Take the median on a 180° circle so a
    // single bad frame cannot reverse the scan across the angle seam.
    const delta = (deg: number) => normalizeAxisDeg(2 * deg) / 2;
    const cost = (a: number) => this.samples.reduce((sum, b) => sum + Math.abs(delta(a - b)), 0);
    const median = this.samples.reduce((a, b) => cost(a) < cost(b) ? a : b);
    const change = delta(median - current);
    if (Math.abs(change) < 1) return current;
    return normalizeAxisDeg(Math.round((current + change) * 2) / 2);
  }
}
