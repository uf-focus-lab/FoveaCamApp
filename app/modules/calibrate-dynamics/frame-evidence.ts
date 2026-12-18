// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { makeMat } from "@lib/mat";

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

  beginSweep() {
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
    // Prefer a verified LED spot over ambient highlights when choosing a
    // representative image. The image itself is always one actual exposure.
    const score = spotPeak === undefined ? peak : this.max + spotPeak;
    if (score >= this.batchPeak) {
      this.batchPeak = score;
      this.scan.set(this.sample);
    }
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
