// The calibration target as a camera of a known rig records it: the display's
// light, resampled, blurred and noisy. Ported from `render` of scripts/target-detect.py.

import { FRAME_MODULES, markerBit, type TargetLayout } from "@lib/target-pattern";

const [W, H] = [1440, 1080];
const SAMPLES = 5, NODE = 8, FULL = 4095;
/** Light of an antialiased edge over its code value. */
const GAMMA = 2.2;

export interface Optics {
  /** Sigma, px. */
  blur: number;
  dark: number;
  read: number;
  electrons: number;
  /** The camera resolves the green subpixels. */
  stripes: boolean;
}
export const WIDE_OPTICS: Optics = { blur: 0.7, dark: 0.02, read: 0.008, electrons: 10_000, stripes: false };
export const FOVEA_OPTICS: Optics = { ...WIDE_OPTICS, blur: 1, stripes: true };

/** Emitted light per display pixel. */
export function panelLight(layout: TargetLayout): Float32Array {
  const { width, height, dot, module } = layout, light = new Float32Array(width * height), r = dot / 2, n = Math.ceil(r), disc = new Float32Array(4 * n * n);
  for (let y = 0; y < 2 * n; y++) for (let x = 0; x < 2 * n; x++) {
    let inside = 0;
    for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) if (Math.hypot(x + (i + 0.5) / 8 - n, y + (j + 0.5) / 8 - n) <= r) inside++;
    disc[y * 2 * n + x] = (inside / 64) ** GAMMA;
  }
  for (const { u, v } of layout.dots) for (let y = 0; y < 2 * n; y++) light.set(disc.subarray(y * 2 * n, (y + 1) * 2 * n), (v - n + y) * width + u - n);
  for (const { id, u, v } of layout.markers) for (let row = 0; row < FRAME_MODULES; row++) for (let col = 0; col < FRAME_MODULES; col++) {
    const frame = row === 0 || col === 0 || row === 7 || col === 7, border = row === 1 || col === 1 || row === 6 || col === 6;
    if (!frame && (border || !markerBit(id, row - 2, col - 2))) continue;
    const x = u + (col - FRAME_MODULES / 2) * module, y = v + (row - FRAME_MODULES / 2) * module;
    for (let k = 0; k < module; k++) light.fill(1, (y + k) * width + x, (y + k) * width + x + module);
  }
  return light;
}

function smoothed(light: Float32Array, width: number): Float32Array {
  const out = new Float32Array(light.length);
  for (let i = width + 1; i < light.length - width - 1; i++)
    out[i] = (light[i - width - 1]! + light[i - width]! + light[i - width + 1]! + light[i - 1]! + light[i]! + light[i + 1]! + light[i + width - 1]! + light[i + width]! + light[i + width + 1]!) / 9;
  return out;
}

function blurred(image: Float32Array, sigma: number): Float32Array {
  const n = Math.ceil(4 * sigma), kernel = Array.from({ length: 2 * n + 1 }, (_, i) => Math.exp(-((i - n) ** 2) / (2 * sigma ** 2))), sum = kernel.reduce((a, b) => a + b);
  const pass = (from: Float32Array, step: number, length: number, inside: (i: number) => number) => {
    const to = new Float32Array(from.length);
    for (let i = 0; i < from.length; i++) {
      const at = inside(i);
      let v = 0;
      for (let k = -n; k <= n; k++) { const j = Math.min(length - 1, Math.max(0, at + k)) - at; v += kernel[k + n]! * from[i + j * step]!; }
      to[i] = v / sum;
    }
    return to;
  };
  return pass(pass(image, 1, W, i => i % W), W, H, i => (i / W) | 0);
}

export class TargetScene {
  readonly light: Float32Array;
  private smooth: Float32Array | null = null;
  constructor(readonly layout: TargetLayout) { this.light = panelLight(layout); }

  /** The noiseless picture, 0..1 of the light. `toPixel`: display mm to the camera's pixel. */
  picture(toPixel: (x: number, y: number, out: Float64Array) => void, seed: [number, number], optics: Optics): Float32Array {
    const { width, height, pitchMm } = this.layout, uv = new Float64Array(2);
    const cols = W / NODE + 3, rows = H / NODE + 3, U = new Float64Array(cols * rows), V = new Float64Array(cols * rows);
    let scale = 1;
    const place = (px: number, py: number, [x, y]: [number, number]): [number, number] => {
      for (let i = 0; i < 12; i++) {
        toPixel(x, y, uv); const ex = px - uv[0]!, ey = py - uv[1]!;
        toPixel(x + 1, y, uv); const a = uv[0]! - px + ex, c = uv[1]! - py + ey;
        toPixel(x, y + 1, uv); const b = uv[0]! - px + ex, d = uv[1]! - py + ey, det = a * d - b * c;
        scale = Math.hypot(a, c) * pitchMm;
        x += (d * ex - b * ey) / det; y += (a * ey - c * ex) / det;
        if (Math.hypot(ex, ey) < 1e-7) break;
      }
      return [x, y];
    };
    let left = seed;
    for (let r = 0; r < rows; r++) {
      let at = left;
      for (let c = 0; c < cols; c++) {
        at = place((c - 1) * NODE, (r - 1) * NODE, at);
        if (c === 0) left = at;
        U[r * cols + c] = at[0] / pitchMm + width / 2; V[r * cols + c] = at[1] / pitchMm + height / 2;
      }
    }
    const fine = scale < 0.5, step = 1 / (SAMPLES * scale), light = fine ? (this.smooth ??= smoothed(this.light, width)) : this.light, stripes = optics.stripes && !fine;
    const image = new Float32Array(W * H);
    for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
      let sum = 0;
      for (let j = 0; j < SAMPLES; j++) for (let i = 0; i < SAMPLES; i++) {
        const gx = (px + (i + 0.5) / SAMPLES - 0.5) / NODE + 1, gy = (py + (j + 0.5) / SAMPLES - 0.5) / NODE + 1, cx = gx | 0, cy = gy | 0, fx = gx - cx, fy = gy - cy, k = cy * cols + cx;
        const w0 = (1 - fx) * (1 - fy), w1 = fx * (1 - fy), w2 = (1 - fx) * fy, w3 = fx * fy;
        const u = w0 * U[k]! + w1 * U[k + 1]! + w2 * U[k + cols]! + w3 * U[k + cols + 1]!, v = w0 * V[k]! + w1 * V[k + 1]! + w2 * V[k + cols]! + w3 * V[k + cols + 1]!;
        if (u < 0 || v < 0 || u >= width || v >= height) continue;
        const iu = u | 0, iv = v | 0;
        let value = light[iv * width + iu]!;
        if (stripes && value) {
          const s = (1 / 6 - Math.abs(u - iu - 0.5)) / step + 0.5, t = (0.4 - Math.abs(v - iv - 0.5)) / step + 0.5;
          value *= 3.75 * Math.min(1, Math.max(0, s)) * Math.min(1, Math.max(0, t));
        }
        sum += value;
      }
      image[py * W + px] = sum / SAMPLES ** 2;
    }
    return blurred(image, optics.blur);
  }
}

/** One 12-bit frame, as the camera's 16-bit format carries it. `level`: a dot's peak over full scale. */
export function exposed(picture: Float32Array, level: number, optics: Optics, noise: Float32Array, offset: number): Uint16Array {
  const raw = new Uint16Array(picture.length), { dark, read, electrons } = optics, mask = noise.length - 1;
  for (let i = 0; i < raw.length; i++) {
    const v = picture[i]! * level + dark, n = v + noise[(i + offset) & mask]! * Math.sqrt(read * read + v / electrons);
    raw[i] = Math.min(FULL, Math.max(0, Math.round(n * FULL))) << 4;
  }
  return raw;
}

/** Uniform numbers in 0..1 that repeat for a seed. */
export function randomOf(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function normalOf(seed: number): () => number {
  const u = randomOf(seed);
  return () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
}
export const FRAME = { width: W, height: H };
