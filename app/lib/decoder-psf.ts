// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { intensityAt, type CheckerImage } from "./checker-detail";
import type { DecoderCell, DecoderCellId } from "./decoder-inspection";

export type PsfAxis = { radius: number; samples: number };

export type PsfTile = {
  pixels: Float32Array;
  x: PsfAxis;
  y: PsfAxis;
  xProfile: Float32Array;
  yProfile: Float32Array;
};
export type PsfEnvelope = {
  count: number;
  xMin: Float32Array;
  xMax: Float32Array;
  yMin: Float32Array;
  yMax: Float32Array;
};

export type DecoderPsfFocus = { selectedCell: DecoderCellId; requestId?: number };

/** An exact decoder-frame measurement of the hovered cell. */
export type DecoderPsf = {
  seq: number;
  seqExact?: string;
  selectedCell: DecoderCellId | null;
  tile: PsfTile;
  envelope?: PsfEnvelope;
  requestId?: number;
};

export type PsfCell = DecoderCell & {
  /** False for dark cells and cells with an incomplete inferred footprint. */
  aggregate?: boolean;
  /** Pixel chips have an inferred center, rather than a tracked spot center. */
  refineCenter?: boolean;
};

type Limits = { left: number; right: number; top: number; bottom: number };
type Site = { cell: PsfCell; center: DecoderCell["center"]; support: Limits };
type TileGrid = Pick<PsfTile, "pixels" | "x" | "y">;
type PsfMeasurement = Pick<DecoderPsf, "tile" | "envelope">;

export function pointInDecoderCell({ x, y }: DecoderCell["center"], polygon: DecoderCell["polygon"]): boolean {
  return containsPoint(polygon, x, y);
}

function containsPoint(polygon: DecoderCell["polygon"], x: number, y: number): boolean {
  let inside = false;
  let a = polygon[polygon.length - 1];
  for (const b of polygon) {
    if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    a = b;
  }
  return inside;
}

function opticalCenter(image: CheckerImage, cell: PsfCell, support: Limits) {
  const { center, polygon } = cell;
  if (!cell.refineCenter) return center;
  const lowX = Math.max(0, Math.ceil(support.left));
  const highX = Math.min(image.width - 1, Math.floor(support.right));
  const lowY = Math.max(0, Math.ceil(support.top));
  const highY = Math.min(image.height - 1, Math.floor(support.bottom));
  let min = 255, max = 0;
  for (let y = lowY; y <= highY; y++) {
    for (let x = lowX; x <= highX; x++) {
      if (!containsPoint(polygon, x, y)) continue;
      const value = intensityAt(image, y * image.width + x);
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  const threshold = min + (max - min) / 2;
  let weightedX = 0, weightedY = 0, weight = 0;
  for (let y = lowY; y <= highY; y++) {
    for (let x = lowX; x <= highX; x++) {
      const value = intensityAt(image, y * image.width + x) - threshold;
      if (value <= 0 || !containsPoint(polygon, x, y)) continue;
      weightedX += value * x;
      weightedY += value * y;
      weight += value;
    }
  }
  return weight ? { x: weightedX / weight, y: weightedY / weight } : center;
}

function siteFor(image: CheckerImage, cell: PsfCell): Site | undefined {
  if (cell.polygon.length < 3) return;
  const support = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
  for (const { x, y } of cell.polygon) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    support.left = Math.min(support.left, x);
    support.right = Math.max(support.right, x);
    support.top = Math.min(support.top, y);
    support.bottom = Math.max(support.bottom, y);
  }
  const center = opticalCenter(image, cell, support);
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) return;
  return { cell, center, support };
}

function makeTile(axis: PsfAxis): TileGrid {
  return { pixels: new Float32Array(axis.samples ** 2), x: axis, y: axis };
}

/** A footprint bounds both the sample position and its contributing pixel
 * centers. With incomplete bilinear support, normalize the observed weights. */
function sampleWithinCell(image: CheckerImage, polygon: PsfCell["polygon"], x: number, y: number): number {
  if (!containsPoint(polygon, x, y)) return NaN;
  const left = Math.floor(x), top = Math.floor(y), right = left + 1, bottom = top + 1;
  const dx = x - left, dy = y - top;
  const { width } = image;
  if (dx === 0 && dy === 0) return intensityAt(image, top * width + left);
  let value = 0, weight = 0;
  if (containsPoint(polygon, left, top)) {
    const w = (1 - dx) * (1 - dy);
    value += w * intensityAt(image, top * width + left);
    weight += w;
  }
  if (dx > 0 && containsPoint(polygon, right, top)) {
    const w = dx * (1 - dy);
    value += w * intensityAt(image, top * width + right);
    weight += w;
  }
  if (dy > 0 && containsPoint(polygon, left, bottom)) {
    const w = (1 - dx) * dy;
    value += w * intensityAt(image, bottom * width + left);
    weight += w;
  }
  if (dx > 0 && dy > 0 && containsPoint(polygon, right, bottom)) {
    const w = dx * dy;
    value += w * intensityAt(image, bottom * width + right);
    weight += w;
  }
  return weight ? value / weight : NaN;
}

function sampleSite(image: CheckerImage, site: Site, grid: TileGrid, pixels: Float32Array) {
  const { width, height } = image;
  const { cell: { polygon }, center, support } = site;
  const { x, y } = grid;
  const left = Math.max(0, x.radius + Math.ceil(Math.max(0, support.left) - center.x));
  const right = Math.min(x.samples - 1, x.radius + Math.floor(Math.min(width - 1, support.right) - center.x));
  const top = Math.max(0, y.radius + Math.ceil(Math.max(0, support.top) - center.y));
  const bottom = Math.min(y.samples - 1, y.radius + Math.floor(Math.min(height - 1, support.bottom) - center.y));
  for (let i = top; i <= bottom; i++) {
    const py = Math.max(0, Math.min(height - 1, center.y + (i - y.radius)));
    for (let j = left; j <= right; j++) {
      const px = Math.max(0, Math.min(width - 1, center.x + (j - x.radius)));
      pixels[i * x.samples + j] = sampleWithinCell(image, polygon, px, py);
    }
  }
  return { left, right, top, bottom };
}

function readProfile(image: CheckerImage, sites: readonly Site[], axis: "X" | "Y", radius: number) {
  const length = 2 * radius + 1;
  const profile = new Float32Array(length), weights = new Uint32Array(length);
  const min = new Float32Array(length).fill(Infinity), max = new Float32Array(length).fill(-Infinity);
  const horizontal = axis === "X";
  const { width, height } = image;
  for (const { cell: { polygon }, center, support } of sites) {
    const along = horizontal ? center.x : center.y, cross = horizontal ? center.y : center.x;
    const crossLimit = horizontal ? height - 1 : width - 1;
    if (cross < 0 || cross > crossLimit) continue;
    const alongLimit = horizontal ? width - 1 : height - 1;
    const start = Math.max(-radius, Math.ceil(Math.max(0, horizontal ? support.left : support.top) - along));
    const end = Math.min(radius, Math.floor(Math.min(alongLimit, horizontal ? support.right : support.bottom) - along));
    for (let offset = start; offset <= end; offset++) {
      const at = Math.max(0, Math.min(alongLimit, along + offset));
      const value = sampleWithinCell(image, polygon, horizontal ? at : cross, horizontal ? cross : at);
      if (!Number.isFinite(value)) continue;
      const i = offset + radius;
      profile[i] += value;
      weights[i]++;
      min[i] = Math.min(min[i], value);
      max[i] = Math.max(max[i], value);
    }
  }
  for (let i = 0; i < length; i++) profile[i] = weights[i] ? profile[i] / weights[i] : NaN;
  return { profile, min, max };
}

function sampleDecoderPsf(image: CheckerImage, site: Site, axis: PsfAxis): PsfTile {
  const tile = makeTile(axis);
  tile.pixels.fill(NaN);
  sampleSite(image, site, tile, tile.pixels);
  return { ...tile, xProfile: readProfile(image, [site], "X", tile.x.radius).profile,
    yProfile: readProfile(image, [site], "Y", tile.y.radius).profile };
}

function buildMeanPsf(image: CheckerImage, sites: readonly Site[], axis: PsfAxis): PsfMeasurement | undefined {
  if (!sites.length) return;
  const tile = makeTile(axis);
  const { x, y, pixels } = tile;
  const scratch = new Float32Array(pixels.length);
  const weights = new Uint32Array(pixels.length);
  for (const site of sites) {
    const { left, right, top, bottom } = sampleSite(image, site, tile, scratch);
    for (let row = top; row <= bottom; row++) {
      for (let column = left; column <= right; column++) {
        const index = row * x.samples + column, value = scratch[index];
        if (!Number.isFinite(value)) continue;
        pixels[index] += value;
        weights[index]++;
      }
    }
  }
  for (let i = 0; i < pixels.length; i++) pixels[i] = weights[i] ? pixels[i] / weights[i] : NaN;
  const xLine = readProfile(image, sites, "X", x.radius), yLine = readProfile(image, sites, "Y", y.radius);
  return {
    tile: { ...tile, xProfile: xLine.profile, yProfile: yLine.profile },
    envelope: { count: sites.length, xMin: xLine.min, xMax: xLine.max, yMin: yLine.min, yMax: yLine.max },
  };
}

/** Prepare one square, native-camera-pixel grid for every selection in this frame. */
export function prepareDecoderPsf(image: CheckerImage, cells: Iterable<PsfCell>) {
  const sites: Site[] = [];
  let extent = 1;
  for (const cell of cells) {
    const site = siteFor(image, cell);
    if (!site) continue;
    const { center, support } = site;
    extent = Math.max(extent, center.x - support.left, support.right - center.x,
      center.y - support.top, support.bottom - center.y);
    sites.push(site);
  }
  const radius = Math.ceil(extent);
  const axis = { radius, samples: 2 * radius + 1 };
  return (selectedCell: DecoderCellId | null): PsfMeasurement | undefined => {
    if (selectedCell) {
      const site = sites.find(({ cell }) => samePsfSelection(cell, selectedCell));
      return site && { tile: sampleDecoderPsf(image, site, axis) };
    }
    const complete = sites.filter(({ cell, support }) => cell.aggregate !== false &&
      support.left >= -0.5 && support.top >= -0.5 &&
      support.right <= image.width - 0.5 && support.bottom <= image.height - 0.5);
    return buildMeanPsf(image, complete, axis);
  };
}

export function psfCenterline(tile: PsfTile, axis: "X" | "Y"): Float32Array {
  return axis === "X" ? tile.xProfile : tile.yProfile;
}

export function samePsfSelection(first: DecoderCellId | null, next: DecoderCellId | null): boolean {
  return first === next || first?.row === next?.row && first?.column === next?.column;
}

