import { encodeFrame } from "../../../lib/ring-code.ts";
import type { RingImage } from "../../../orchestrator/ring-kernel.ts";

export type Synth = {
  width?: number;
  height?: number;
  r?: number;
  /** y-axis gain deficit (0 = circle). */
  ecc?: number;
  /** Phase offset of the y axis, degrees — with `ecc` this rotates AND
   *  squashes the path (20° ≈ 1.5:1 axes). */
  phaseDeg?: number;
  /** Brightness at the dim end of the ring (1 = uniform). */
  grad?: number;
  /** Gaussian dot sigma, px. */
  sigma?: number;
  /** Path samples per chip. */
  spcTarget?: number;
  seed?: number;
};

/** Deterministic LCG + Box–Muller (the reference's seeded normal noise). */
function noise(seed: number): () => number {
  let s = (seed >>> 0) + 0x9e3779b9;
  const unit = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s + 1) / 4294967297;
  };
  return () =>
    Math.sqrt(-2 * Math.log(unit())) * Math.cos(2 * Math.PI * unit());
}

/**
 * Port of `ringdebug.synth`: chips painted as blurred dots along an elliptical
 * path, shaded around the turn, with a 12-bit sensor's noise floor. Returned as
 * BGRA8 (the reader's input format), so the 12-bit range is scaled down.
 */
export function synth(text: string, o: Synth = {}): RingImage {
  const {
    width = 720,
    height = 720,
    r = 240,
    ecc = 0.06,
    phaseDeg = 20,
    grad = 0.4,
    sigma = 3.2,
    spcTarget = 6,
    seed = 0,
  } = o;
  const chips = encodeFrame(new Uint8Array([...Buffer.from(text, "latin1")]));
  const n = chips.length * spcTarget;
  const img = new Float64Array(width * height);
  const reach = Math.ceil(4 * sigma);
  const phase = (phaseDeg * Math.PI) / 180;
  for (let i = 0; i < n; i++) {
    if (!chips[Math.floor((i / n) * chips.length)]) continue;
    const t = (2 * Math.PI * i) / n;
    const px = width / 2 + r * Math.cos(t);
    const py = height / 2 + r * (1 - ecc) * Math.sin(t + phase);
    const weight = grad + (1 - grad) * (0.5 + 0.5 * Math.cos(t));
    const x0 = Math.max(0, Math.floor(px) - reach);
    const x1 = Math.min(width - 1, Math.floor(px) + reach);
    const y0 = Math.max(0, Math.floor(py) - reach);
    const y1 = Math.min(height - 1, Math.floor(py) + reach);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++)
        img[y * width + x] +=
          weight *
          Math.exp(-((x - px) ** 2 + (y - py) ** 2) / (2 * sigma ** 2));
  }
  let peak = 0;
  for (const v of img) if (v > peak) peak = v;
  const gauss = noise(seed);
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < img.length; i++) {
    const v =
      Math.min(1, (img[i] / (peak || 1)) * 1.4) * 4095 + 60 + gauss() * 25;
    const byte = Math.max(0, Math.min(255, Math.round((v / 4095) * 255)));
    data[i * 4] = byte;
    data[i * 4 + 1] = byte;
    data[i * 4 + 2] = byte;
    data[i * 4 + 3] = 255;
  }
  return { data, width, height, channels: 4 };
}
