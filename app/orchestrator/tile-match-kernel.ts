// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Finds one fovea in the wide view, first as a whole and then by tiles, for
// one request at a time. Inputs `fovea` and `wide` arrive at one common scale.
// The tiles sit on a lattice of wide pixels, so two kernels on the same wide
// pipe (one per eye) name the same scene points alike.
// spec: docs/spec/orchestration/vision.md#tile-match

import type { Point2d } from "core/Geometry";
import { cvtColor, gaussianAsync, matchTemplate, minMaxLoc, slice, wrapPerspective, type Mat } from "core/Vision";
import { makeMat } from "@lib/mat";
import type { TileMatch, TileMatchAnswer, TileMatchRequest } from "@lib/tile-match";
import type { FrameSet, KernelFrame, KernelOutput, VisionKernel } from "./vision-kernel.js";

type Gray = Mat<Uint8Array>;
type Flat = Mat<Float32Array>;

/** Params that stay for the kernel's life. */
export interface TileMatchSetup {
  kind?: "tile-match";
  /** Native fovea frame size, px. */
  foveaSize: { width: number; height: number };
  /** Matching px per native wide px. */
  wideScale: number;
}

/** Tile side and lattice pitch, native wide px. */
const TILE = 33;
const PITCH = 20;
/** How far a tile may lie from where the whole frame puts it, native wide px. */
const SEARCH = 5;
/** Part of the fovea frame the whole-frame match uses: its border may be empty after the homography. */
const CORE = 0.9;
/** Local-mean radius, native wide px: exposure and lamp falloff drop out below it. */
const FLATTEN = 10;
const MIN_TILE_SCORE = 0.8;
/** A tile needs gradients on both axes: smallest over largest eigenvalue of its structure tensor. */
const MIN_ISOTROPY = 0.08;
/** Radius around the whole-frame peak that belongs to it, native wide px. */
const LOBE = 6;
/** The matcher calls a needle featureless below one unit of deviation. */
const CONTRAST = 64;

/** Log image about its mean, so that what a warp leaves empty is 0 and stays neutral. */
function logOf(gray: Gray): Flat {
  let low = 255, high = 0;
  for (const v of gray) {
    if (v < low) low = v;
    if (v > high) high = v;
  }
  const floor = 0.02 * Math.max(high - low, 1) - low;
  const levels = Float32Array.from({ length: 256 }, (_, v) => CONTRAST * Math.log(Math.max(v + floor, 1e-6)));
  let sum = 0;
  for (const v of gray) sum += levels[v]!;
  const mean = sum / gray.length;
  return makeMat(Float32Array.from(gray, v => levels[v]! - mean), [...gray.shape]) as Flat;
}

const pairwise = (a: Gray, b: Gray, of: (a: number, b: number) => number): Gray =>
  makeMat(Uint8Array.from(a, (v, i) => of(v, b[i]!)), [...a.shape]) as Gray;

async function minusLocalMean(image: Flat, sigma: number): Promise<Flat> {
  const mean = await gaussianAsync(image, 2 * Math.ceil(3 * sigma) + 1, sigma);
  for (let i = 0; i < image.length; i++) image[i]! -= mean[i]!;
  return image;
}

/** The peak of a correlation map to a fraction of a pixel, and the best other peak further than `lobe` from it;
 *  null at the map's border. A slope of the peak itself is no other peak, however wide the peak is. */
export function peakOf(map: Flat, lobe = Infinity): { x: number; y: number; score: number; second: number } | null {
  const [h = 0, w = 0] = map.shape;
  const { x, y, value: score } = minMaxLoc(map).max;
  if (x < 1 || y < 1 || x > w - 2 || y > h - 2) return null;
  const at = (dx: number, dy: number) => map[(y + dy) * w + x + dx]!;
  const vertex = (a: number, b: number, c: number) => (0.5 * (a - c)) / Math.min(a - 2 * b + c, -1e-9);
  const isPeak = (i: number, v: number) => [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1].every(d => map[i + d]! <= v);
  let second = -1;
  for (let j = 1; lobe < Infinity && j < h - 1; j++)
    for (let i = 1; i < w - 1; i++) {
      const v = map[j * w + i]!;
      if (v > second && (i - x) ** 2 + (j - y) ** 2 > lobe ** 2 && isPeak(j * w + i, v)) second = v;
    }
  return { x: x + vertex(at(-1, 0), score, at(1, 0)), y: y + vertex(at(0, -1), score, at(0, 1)), score, second };
}

function textured(tile: Flat): boolean {
  const [h = 0, w = 0] = tile.shape;
  let xx = 0, yy = 0, xy = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, gx = tile[i + 1]! - tile[i - 1]!, gy = tile[i + w]! - tile[i - w]!;
      xx += gx * gx;
      yy += gy * gy;
      xy += gx * gy;
    }
  const mean = (xx + yy) / 2, half = Math.hypot((xx - yy) / 2, xy);
  return mean + half > 0 && (mean - half) / (mean + half) > MIN_ISOTROPY;
}

/** `scale · H · 1/scale` between pixel grids whose centers sit at half pixels. */
function scaled(h: number[], sx: number, sy: number): Mat<Float64Array> {
  const multiply = (a: number[], b: number[]) =>
    Array.from({ length: 9 }, (_, i) => [0, 1, 2].reduce((sum, k) => sum + a[3 * Math.floor(i / 3) + k]! * b[3 * k + (i % 3)]!, 0));
  const up = [sx, 0, (sx - 1) / 2, 0, sy, (sy - 1) / 2, 0, 0, 1];
  const down = [1 / sx, 0, (1 / sx - 1) / 2, 0, 1 / sy, (1 / sy - 1) / 2, 0, 0, 1];
  return makeMat(Float64Array.from(multiply(up, multiply(h, down))), [3, 3]);
}

/** Native px from px at `scale`, both counted at pixel centers. */
const native = (p: number, scale: number) => (p + 0.5) / scale - 0.5;
const scaledTo = (p: number, scale: number) => (p + 0.5) * scale - 0.5;

export function createTileMatchKernel(initial: Record<string, unknown>): VisionKernel {
  const { foveaSize, wideScale } = initial as unknown as TileMatchSetup;
  let request: TileMatchRequest | null = null;
  let skip = { fovea: 0, wide: 0 };
  let left = 0;
  /** The least each fovea pixel ever showed: over many mirror poses, the light that skips the mirror. */
  let still: Gray | null = null;
  let wide: { flat: Flat; origin: Point2d } | null = null;

  async function flattenWide({ mat, originX = 0, originY = 0 }: KernelFrame) {
    return { flat: await minusLocalMean(logOf(cvtColor(mat, "RGBA2GRAY")), FLATTEN * wideScale), origin: { x: originX, y: originY } };
  }

  /** A block of the wide view that holds every place `half` around the wanted centers. */
  function crop({ flat, origin }: NonNullable<typeof wide>, x: [number, number], y: [number, number], half: Point2d) {
    const [h = 0, w = 0] = flat.shape;
    const to = (p: number, o: number) => scaledTo(p - o, wideScale);
    const x0 = Math.max(0, Math.floor(to(x[0], origin.x) - half.x)), x1 = Math.min(w, Math.ceil(to(x[1], origin.x) + half.x) + 1);
    const y0 = Math.max(0, Math.floor(to(y[0], origin.y) - half.y)), y1 = Math.min(h, Math.ceil(to(y[1], origin.y) + half.y) + 1);
    if (x1 - x0 < 2 * half.x + 3 || y1 - y0 < 2 * half.y + 3) return null;
    return { x0, y0, mat: slice(flat, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }) };
  }

  async function answer(asked: TileMatchRequest, view: NonNullable<typeof wide>, gray: Gray): Promise<TileMatchAnswer> {
    const [h = 0, w = 0] = gray.shape;
    const sx = w / foveaSize.width, sy = h / foveaSize.height;
    const upright = wrapPerspective(logOf(gray), scaled(asked.homography, sx, sy));
    const fovea = await minusLocalMean(upright, FLATTEN * wideScale);
    const out: TileMatchAnswer = { epoch: asked.epoch, frame: null, tiles: [] };

    const cw = 2 * Math.floor((w * CORE) / 2), ch = 2 * Math.floor((h * CORE) / 2);
    const cx = Math.floor((w - cw) / 2), cy = Math.floor((h - ch) / 2);
    const block = crop(view, asked.look.x, asked.look.y, { x: w / 2, y: h / 2 });
    if (!block) return out;
    const whole = peakOf(await matchTemplate(block.mat, slice(fovea, { x: cx, y: cy, width: cw, height: ch }), "CCOEFF_NORMED"), LOBE * wideScale);
    if (!whole) return out;
    /** Matching px of the wide view minus those of the fovea. */
    const shift = { x: block.x0 + whole.x - cx, y: block.y0 + whole.y - cy };
    out.frame = {
      at: {
        x: view.origin.x + native(shift.x + (w - 1) / 2, wideScale),
        y: view.origin.y + native(shift.y + (h - 1) / 2, wideScale),
      },
      score: whole.score, second: whole.second,
    };
    if (!asked.tiles) return out;

    const [vh = 0, vw = 0] = view.flat.shape;
    const side = 2 * Math.floor((TILE * wideScale) / 2) + 1, half = (side - 1) / 2, reach = Math.ceil(SEARCH * wideScale);
    const { at } = out.frame;
    const spanX = foveaSize.width * sx / wideScale / 2 - TILE / 2, spanY = foveaSize.height * sy / wideScale / 2 - TILE / 2;
    for (let j = Math.ceil((at.y - spanY) / PITCH); j * PITCH <= at.y + spanY; j++)
      for (let i = Math.ceil((at.x - spanX) / PITCH); i * PITCH <= at.x + spanX; i++) {
        const mx = Math.round(scaledTo(i * PITCH - view.origin.x, wideScale)), my = Math.round(scaledTo(j * PITCH - view.origin.y, wideScale));
        if (mx < half || my < half || mx + half >= vw || my + half >= vh) continue;
        const tile = slice(view.flat, { x: mx - half, y: my - half, width: side, height: side });
        if (!textured(tile)) continue;
        const fx = Math.round(mx - shift.x), fy = Math.round(my - shift.y);
        const x0 = Math.max(0, fx - half - reach), y0 = Math.max(0, fy - half - reach);
        const x1 = Math.min(w, fx + half + reach + 1), y1 = Math.min(h, fy + half + reach + 1);
        if (x1 - x0 < side + 2 || y1 - y0 < side + 2) continue;
        const peak = peakOf(await matchTemplate(slice(fovea, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }), tile, "CCOEFF_NORMED"));
        if (!peak || peak.score < MIN_TILE_SCORE) continue;
        out.tiles.push({
          id: j * 10_000 + i,
          wide: { x: view.origin.x + native(mx, wideScale), y: view.origin.y + native(my, wideScale) },
          fovea: { x: native(x0 + peak.x + half, sx), y: native(y0 + peak.y + half, sy) },
          score: peak.score,
        } satisfies TileMatch);
      }
    return out;
  }

  return {
    setParams(params) {
      const { request: next } = params as { request?: TileMatchRequest | null };
      if (next === undefined) return;
      request = next;
      left = next?.frames ?? 0;
      skip = { fovea: next?.skip ?? 0, wide: next?.skip ?? 0 };
      wide = null;
    },
    async process({ fovea, wide: view }: FrameSet): Promise<KernelOutput> {
      const asked = request;
      if (!asked || left <= 0) return null;
      // The scene holds still, so one wide frame serves every fovea frame of a request.
      if (view && !wide && skip.wide-- <= 0) {
        const flat = await flattenWide(view);
        if (request !== asked) return null;
        wide = flat;
      }
      if (!fovea || skip.fovea-- > 0 || !wide) return null;
      const gray = cvtColor(fovea.mat, "RGBA2GRAY");
      still = still ? pairwise(still, gray, Math.min) : gray;
      const values = await answer(asked, wide, asked.still ? pairwise(gray, still, (a, b) => a - b) : gray);
      if (request !== asked) return null;
      left--;
      return { values: values as unknown as Record<string, unknown>, frames: [] };
    },
    dispose() {
      request = null;
      wide = still = null;
    },
  };
}
