// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a view does to a picture before it is shown.
// spec: docs/spec/orchestration/frame-surface.md#stages

import type { Rect } from "core/Geometry";
import { ANAGLYPH_CHANNELS, type AnaglyphStyle } from "../../../docs/schema/anaglyph.js";
import { COLORMAPS, type Colormap } from "./colormaps.js";

/** `bayer12p`: two 12-bit samples in three bytes, red first; shown demosaiced. */
export type PictureFormat = "rgba8" | "rgb8" | "gray8" | "f32" | "bayer12p";
/** Stored values per pixel. */
export const CHANNELS: Record<PictureFormat, number> = { rgba8: 4, rgb8: 3, gray8: 1, f32: 1, bayer12p: 1.5 };

/** The gain a mosaic gets about its black level (a share of full scale), at its 12 bits. */
export interface Develop {
  gainDb: number;
  black: number;
}

export interface Picture {
  data: Uint8Array | Uint8ClampedArray | Float32Array;
  width: number;
  height: number;
  format: PictureFormat;
  /** Of a `bayer12p` picture. */
  develop?: Develop;
}

/** How a second picture joins the first. */
export type Mix =
  | { mode: "anaglyph"; style: AnaglyphStyle }
  | { mode: "difference" }
  | { mode: "beside" };

/** In the order they apply; an absent stage changes nothing. */
export interface Stages {
  /** The part shown, in texels. */
  crop?: Rect;
  mix?: Mix;
  /** Shows one channel as gray. */
  channel?: 0 | 1 | 2;
  /** Values shown as black and white, in the picture's own units. */
  range?: { min: number; max: number };
  gainDb?: number;
  /** The share of full scale that gain leaves in place. */
  black?: number;
  gamma?: number;
  colormap?: Colormap;
  invert?: boolean;
  /** `nearest` keeps texels as squares; `linear` interpolates, and averages where it shrinks. */
  filter?: "linear" | "nearest";
}

/** Samples per axis averaged into a pixel of a shrunk picture. */
export const samplesPerAxis = (scale: number): number => Math.min(8, Math.max(1, Math.ceil(scale - 1e-6)));
export const gainOf = ({ gainDb = 0 }: Stages): number => 10 ** (gainDb / 20);
/** Units per full scale of a picture's stored values. */
export const unitsOf = (format: PictureFormat): number => (format === "f32" ? 1 : 255);

/** The whole of what `stages` can show of the pictures. */
export function extentOf(a: Pick<Picture, "width" | "height">, b: Pick<Picture, "width" | "height"> | null, { mix }: Stages): Rect {
  if (!mix || !b) return { x: 0, y: 0, width: a.width, height: a.height };
  const height = Math.min(a.height, b.height);
  return { x: 0, y: 0, width: mix.mode === "beside" ? a.width + b.width : Math.min(a.width, b.width), height };
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

/** The stages of a serialized document, or null when a part of it is not one. */
export function parseStages(document: unknown): Stages | null {
  if (typeof document !== "object" || document === null) return null;
  const valid: { [K in keyof Required<Stages>]: (v: unknown) => boolean } = {
    crop: (v) => ["x", "y", "width", "height"].every((k) => finite(record(v)[k])),
    mix: (v) => {
      const { mode, style } = record(v);
      return mode === "difference" || mode === "beside" || (mode === "anaglyph" && typeof style === "string" && Object.hasOwn(ANAGLYPH_CHANNELS, style));
    },
    channel: (v) => v === 0 || v === 1 || v === 2,
    range: (v) => finite(record(v).min) && finite(record(v).max),
    gainDb: finite,
    black: finite,
    gamma: finite,
    colormap: (v) => (COLORMAPS as readonly unknown[]).includes(v),
    invert: (v) => typeof v === "boolean",
    filter: (v) => v === "linear" || v === "nearest",
  };
  return Object.entries(document).every(([k, v]) => valid[k as keyof Stages]?.(v)) ? (document as Stages) : null;
}
