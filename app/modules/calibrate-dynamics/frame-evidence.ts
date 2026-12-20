// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { makeMat } from "@lib/mat";
import type { Zoom } from "./procedure";

/** A plain frame's black level in noise spreads above the noise mean (its
 *  ring or dots may light most of the window, so the noise is read from the
 *  window's darker quarter: 25th percentile, and its distance to the 5th). */
const NOISE_CUT = 4;
const NOISE_LOW = 0.05, NOISE_HIGH = 0.25;
/** Gaussian quantiles of NOISE_LOW and NOISE_HIGH, in standard deviations. */
const Z_LOW = -1.645, Z_HIGH = -0.674;

const maxPreviewSide = 480;

/** Working images for a single camera. The trail keeps one sensor-depth
 *  maximum per preview pixel, independent of how many frames were captured. */
export class FrameEvidence {
  private readonly step: number;
  private readonly columns: number;
  private readonly rows: number;
  private readonly display: Uint8Array;
  private readonly sample: Uint16Array;
  private readonly alignment: Uint16Array;
  private readonly scan: Uint16Array;
  private readonly trail: Uint16Array;
  private hasAlignment = false;
  private sweepActive = false;
  private hasTrail = false;
  private batchPeak = -1;
  private window: { zoom: Zoom; peak: Uint16Array; seen: boolean } | null = null;
  /** The window's peak over rejected (clipped) exposures only. */
  private clipped: { zoom: Zoom; peak: Uint16Array; seen: boolean } | null = null;
  /** The window's peak over the sweep's single-pulse flashes. */
  private flashes: { zoom: Zoom; peak: Uint16Array; seen: boolean } | null = null;

  constructor(private readonly width: number, private readonly height: number, private readonly max: number) {
    this.step = Math.max(1, Math.ceil(Math.max(width, height) / maxPreviewSide));
    this.columns = Math.ceil(width / this.step);
    this.rows = Math.ceil(height / this.step);
    const size = this.columns * this.rows;
    this.sample = new Uint16Array(size);
    this.alignment = new Uint16Array(size);
    this.scan = new Uint16Array(size);
    this.trail = new Uint16Array(size);
    // Fixed per-camera display curve. The lift reveals dim flashes while
    // keeping images from different frames and sweeps comparable.
    this.display = Uint8Array.from({ length: max + 1 }, (_, i) => Math.round(255 * Math.sqrt(i / max)));
  }

  observeAlignment(pixels: Uint16Array) {
    this.reduce(pixels, this.alignment);
    this.hasAlignment = true;
  }

  /** Starts a sweep; with `zoom`, also keeps a sensor-resolution peak of that window. */
  beginSweep(zoom?: Zoom | null) {
    this.window = zoom ? { zoom, peak: new Uint16Array(zoom.width * zoom.height), seen: false } : null;
    this.clipped = zoom ? { zoom, peak: new Uint16Array(zoom.width * zoom.height), seen: false } : null;
    this.flashes = zoom ? { zoom, peak: new Uint16Array(zoom.width * zoom.height), seen: false } : null;
    this.sweepActive = true;
    this.trail.fill(0);
    this.hasTrail = false;
    this.beginBatch();
  }

  beginBatch() {
    this.batchPeak = -1;
  }

  observeScan(pixels: Uint16Array, spotPeak?: number) {
    if (!this.sweepActive) return;
    const peak = this.reduce(pixels, this.sample);
    for (let i = 0; i < this.sample.length; i++) {
      if (this.sample[i] > this.trail[i]) this.trail[i] = this.sample[i];
    }
    this.hasTrail = true;
    if (this.window) this.peakWindow(pixels, this.window);
    // Prefer a verified LED spot over ambient highlights when choosing a
    // representative image. The image itself is always one actual exposure.
    const score = spotPeak === undefined ? peak : this.max + spotPeak;
    if (score >= this.batchPeak) {
      this.batchPeak = score;
      this.scan.set(this.sample);
    }
  }

  /** A clipped exposure, kept apart so a measured picture never shows it. */
  observeClipped(pixels: Uint16Array) {
    if (this.sweepActive && this.clipped) this.peakWindow(pixels, this.clipped);
  }

  observeFlash(pixels: Uint16Array) {
    if (this.sweepActive && this.flashes) this.peakWindow(pixels, this.flashes);
  }

  /** The flashes' window: the dots a cell measured by flashes alone shows. */
  flashFrame() {
    return this.zoomFrame(this.flashes, false);
  }

  /** The clipped exposures' window, full-scale pixels tinted red (RGBA). */
  clippedFrame() {
    const w = this.clipped;
    if (!w?.seen) return undefined;
    const { zoom, peak } = w;
    const bytes = new Uint8Array(zoom.outWidth * zoom.outHeight * 4);
    const sx = zoom.width / zoom.outWidth, sy = zoom.height / zoom.outHeight;
    for (let v = 0; v < zoom.outHeight; v++) {
      const y = Math.min(zoom.height - 1, Math.floor((v + 0.5) * sy));
      for (let u = 0; u < zoom.outWidth; u++) {
        const value = peak[y * zoom.width + Math.min(zoom.width - 1, Math.floor((u + 0.5) * sx))], o = 4 * (v * zoom.outWidth + u);
        const g = this.display[Math.min(this.max, value)];
        if (value >= this.max) { bytes[o] = 255; bytes[o + 1] = 64; bytes[o + 2] = 64; }
        else { bytes[o] = g; bytes[o + 1] = g; bytes[o + 2] = g; }
        bytes[o + 3] = 255;
      }
    }
    return makeMat(bytes, [zoom.outHeight, zoom.outWidth], 4);
  }

  /** Published image pixels per sensor pixel. */
  get scale() {
    return 1 / this.step;
  }

  /** A sensor-resolution crop through the same display curve. */
  crop(pixels: Uint16Array, box: { x: number; y: number; width: number; height: number }) {
    const bytes = new Uint8Array(box.width * box.height);
    for (let y = 0; y < box.height; y++) {
      const row = (box.y + y) * this.width + box.x;
      for (let x = 0; x < box.width; x++) bytes[y * box.width + x] = this.display[Math.min(this.max, pixels[row + x])];
    }
    return makeMat(bytes, [box.height, box.width], 1);
  }

  /** The sweep's window peak, enlarged to the zoom's published size. With
   *  `plain`, the peak-held noise floor is cut to black so only light shows. */
  windowFrame(plain = false) {
    return this.zoomFrame(this.window, plain);
  }

  private zoomFrame(w: { zoom: Zoom; peak: Uint16Array; seen: boolean } | null, plain: boolean) {
    if (!w?.seen) return undefined;
    const { zoom } = w;
    let peak = w.peak;
    if (plain) {
      const sorted = Uint16Array.from(peak).sort();
      const low = sorted[Math.floor(sorted.length * NOISE_LOW)], high = sorted[Math.floor(sorted.length * NOISE_HIGH)];
      const sigma = Math.max(1, (high - low) / (Z_HIGH - Z_LOW)), mean = high - Z_HIGH * sigma;
      const floor = mean + NOISE_CUT * sigma, scale = this.max / Math.max(1, this.max - floor);
      peak = Uint16Array.from(peak, v => Math.min(this.max, Math.max(0, Math.round((v - floor) * scale))));
      peak = withoutSpeckle(peak, zoom.width, zoom.height);
    }
    const bytes = new Uint8Array(zoom.outWidth * zoom.outHeight);
    const sx = zoom.width / zoom.outWidth, sy = zoom.height / zoom.outHeight;
    for (let v = 0; v < zoom.outHeight; v++) {
      const fy = Math.max(0, Math.min(zoom.height - 1, (v + 0.5) * sy - 0.5)), y0 = Math.floor(fy), ty = fy - y0;
      const y1 = Math.min(zoom.height - 1, y0 + 1);
      for (let u = 0; u < zoom.outWidth; u++) {
        const fx = Math.max(0, Math.min(zoom.width - 1, (u + 0.5) * sx - 0.5)), x0 = Math.floor(fx), tx = fx - x0;
        const x1 = Math.min(zoom.width - 1, x0 + 1);
        const top = peak[y0 * zoom.width + x0] * (1 - tx) + peak[y0 * zoom.width + x1] * tx;
        const bottom = peak[y1 * zoom.width + x0] * (1 - tx) + peak[y1 * zoom.width + x1] * tx;
        bytes[v * zoom.outWidth + u] = this.display[Math.min(this.max, Math.round(top * (1 - ty) + bottom * ty))];
      }
    }
    return makeMat(bytes, [zoom.outHeight, zoom.outWidth], 1);
  }

  alignmentFrame() {
    return this.hasAlignment ? this.image(this.alignment) : undefined;
  }

  scanFrame() {
    return this.batchPeak >= 0 ? this.image(this.scan) : undefined;
  }

  trailFrame() {
    return this.hasTrail ? this.image(this.trail) : undefined;
  }

  private image(pixels: Uint16Array) {
    const bytes = new Uint8Array(pixels.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = this.display[Math.min(this.max, pixels[i])];
    return makeMat(bytes, [this.rows, this.columns], 1);
  }

  private peakWindow(pixels: Uint16Array, w: { zoom: Zoom; peak: Uint16Array; seen: boolean }) {
    const { zoom, peak } = w;
    const y0 = Math.max(0, zoom.y), y1 = Math.min(this.height, zoom.y + zoom.height);
    const x0 = Math.max(0, zoom.x), x1 = Math.min(this.width, zoom.x + zoom.width);
    for (let y = y0; y < y1; y++) {
      const row = y * this.width, out = (y - zoom.y) * zoom.width - zoom.x;
      for (let x = x0; x < x1; x++) if (pixels[row + x] > peak[out + x]) peak[out + x] = pixels[row + x];
    }
    w.seen = true;
  }

  // Every source pixel belongs to one disjoint block. Taking its peak
  // retains narrow LED pulses even at the image boundaries.
  private reduce(pixels: Uint16Array, output: Uint16Array) {
    const { step, width, height } = this;
    let i = 0, peak = 0;
    for (let y = 0; y < height; y += step) {
      const bottom = Math.min(height, y + step);
      for (let x = 0; x < width; x += step) {
        const right = Math.min(width, x + step);
        let blockPeak = 0;
        for (let row = y; row < bottom; row++) {
          const start = row * width;
          for (let p = start + x; p < start + right; p++) {
            if (pixels[p] > blockPeak) blockPeak = pixels[p];
          }
        }
        output[i++] = blockPeak;
        if (blockPeak > peak) peak = blockPeak;
      }
    }
    return peak;
  }
}

/** Light the peak hold kept from single pixels (noise peaks over many
 *  exposures) cut to black: a traced ring or dot lights its neighbours too. */
function withoutSpeckle(peak: Uint16Array, width: number, height: number) {
  const out = Uint16Array.from(peak);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!peak[y * width + x]) continue;
    let lit = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const u = x + dx, v = y + dy;
      if ((dx || dy) && u >= 0 && v >= 0 && u < width && v < height && peak[v * width + u]) lit++;
    }
    if (lit < SPECKLE_NEIGHBOURS) out[y * width + x] = 0;
  }
  return out;
}
/** Lit neighbours a lit pixel needs to stay in a plain window picture. */
const SPECKLE_NEIGHBOURS = 2;
