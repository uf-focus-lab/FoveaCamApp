// The display stages on the CPU: the reference the shader is held to.
// spec: docs/spec/orchestration/frame-surface.md#stages
import { ANAGLYPH_CHANNELS } from "../../../docs/schema/anaglyph.js";
import { colormapTable } from "@lib/surface/colormaps";
import { CHANNELS, extentOf, gainOf, samplesPerAxis, unitsOf, type Mix, type Picture, type Stages } from "@lib/surface/stages";

type RGBA = [number, number, number, number];
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function texel({ data, width, height, format }: Picture, x: number, y: number): RGBA {
  if (x < 0 || y < 0 || x >= width || y >= height) return [0, 0, 0, 1];
  const channels = CHANNELS[format];
  const i = (y * width + x) * channels;
  const unit = unitsOf(format);
  if (channels === 1) {
    const v = data[i]! / unit;
    return [v, v, v, 1];
  }
  return [data[i]! / unit, data[i + 1]! / unit, data[i + 2]! / unit, channels === 4 ? data[i + 3]! / unit : 1];
}

function mixed(a: Picture, b: Picture | null, mix: Mix | undefined, x: number, y: number): RGBA {
  if (!mix || !b) return texel(a, x, y);
  if (mix.mode === "beside") return x < a.width ? texel(a, x, y) : texel(b, x - a.width, y);
  const left = texel(a, x, y), right = texel(b, x, y);
  if (mix.mode === "difference") return [0, 1, 2].map((c) => Math.abs(left[c]! - right[c]!)).concat(1) as RGBA;
  const { r, g, b: blue } = ANAGLYPH_CHANNELS[mix.style];
  return [r, g, blue].map((eye, c) => (eye === "left" ? left[c]! : eye === "right" ? right[c]! : 0)).concat(1) as RGBA;
}

/** The shader's output for one view, straight alpha. */
export function renderStages(a: Picture, b: Picture | null, stages: Stages, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const { mix, channel, range, black = 0, gamma = 1, invert, filter = "linear" } = stages;
  const crop = stages.crop ?? extentOf(a, b, stages);
  const lut = stages.colormap && colormapTable(stages.colormap);
  const unit = unitsOf(a.format), gain = gainOf(stages);
  const last = { x: Math.max(crop.x, crop.x + crop.width - 1), y: Math.max(crop.y, crop.y + crop.height - 1) };

  function staged(x: number, y: number): RGBA {
    const c = mixed(a, b, mix, Math.min(last.x, Math.max(crop.x, x)), Math.min(last.y, Math.max(crop.y, y)));
    if (channel !== undefined) c[0] = c[1] = c[2] = c[channel]!;
    for (let i = 0; i < 3; i++) {
      let v = c[i]!;
      if (range) v = clamp01((v * unit - range.min) / (range.max - range.min));
      v = clamp01((v - black) * gain + black);
      c[i] = gamma === 1 ? v : v ** (1 / gamma);
    }
    if (lut) {
      const at = Math.floor(c[0] * 255 + 0.5) * 4;
      for (let i = 0; i < 3; i++) c[i] = lut[at + i]! / 255;
    }
    if (invert) for (let i = 0; i < 3; i++) c[i] = 1 - c[i]!;
    return c;
  }

  const sx = crop.width / width, sy = crop.height / height;
  const nx = filter === "nearest" ? 1 : samplesPerAxis(sx), ny = filter === "nearest" ? 1 : samplesPerAxis(sy);
  const bilinear = filter === "linear" && sx <= 1 && sy <= 1;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let j = 0; j < height; j++)
    for (let i = 0; i < width; i++) {
      const sum: RGBA = [0, 0, 0, 0];
      const add = (x: number, y: number, weight: number) => {
        if (weight) staged(x, y).forEach((v, c) => (sum[c]! += v * weight));
      };
      if (bilinear) {
        const x = crop.x + (i + 0.5) * sx - 0.5, y = crop.y + (j + 0.5) * sy - 0.5;
        const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
        add(x0, y0, (1 - fx) * (1 - fy));
        add(x0 + 1, y0, fx * (1 - fy));
        add(x0, y0 + 1, (1 - fx) * fy);
        add(x0 + 1, y0 + 1, fx * fy);
      } else
        for (let v = 0; v < ny; v++)
          for (let u = 0; u < nx; u++)
            add(Math.floor(crop.x + (i + (u + 0.5) / nx) * sx), Math.floor(crop.y + (j + (v + 0.5) / ny) * sy), 1 / (nx * ny));
      const at = (j * width + i) * 4;
      for (let c = 0; c < 4; c++) out[at + c] = Math.floor(sum[c]! * 255 + 0.5);
    }
  return out;
}
