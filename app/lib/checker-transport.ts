// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Checker readouts between threads: every cell as exact doubles in one array,
// taken apart only when something reads `cells`.
import type { CheckerCell, CheckerReadout } from "./checker-decoder";

/** Per cell: row, column, peak, center x and y, vertex count, then each vertex. */
const HEADER = 6;
export type PackedChecker = { $checker: 1; readout: Omit<CheckerReadout, "cells">; cells: Float64Array };
export type CheckerEyes = { L: CheckerReadout | null; R: CheckerReadout | null };
type Values = Record<string, unknown>;

const packed = new WeakMap<object, Float64Array>();

function packCells(cells: readonly CheckerCell[]): Float64Array {
  let length = 0;
  for (const { polygon } of cells) length += HEADER + 2 * polygon.length;
  const out = new Float64Array(length);
  let at = 0;
  for (const { row, column, peak, center, polygon } of cells) {
    out[at++] = row;
    out[at++] = column;
    out[at++] = peak;
    out[at++] = center.x;
    out[at++] = center.y;
    out[at++] = polygon.length;
    for (const { x, y } of polygon) {
      out[at++] = x;
      out[at++] = y;
    }
  }
  return out;
}

function unpackCells(data: Float64Array): CheckerCell[] {
  const cells: CheckerCell[] = [];
  for (let at = 0; at < data.length; ) {
    const vertices = data[at + HEADER - 1]!, first = at + HEADER;
    cells.push({
      row: data[at]!, column: data[at + 1]!, peak: data[at + 2]!, center: { x: data[at + 3]!, y: data[at + 4]! },
      polygon: Array.from({ length: vertices }, (_, i) => ({ x: data[first + 2 * i]!, y: data[first + 2 * i + 1]! })),
    });
    at = first + 2 * vertices;
  }
  return cells;
}

const cellsOf = (readout: CheckerReadout): Float64Array => packed.get(readout) ?? packCells(readout.cells);

export function packChecker(readout: CheckerReadout, transfer?: ArrayBuffer[]): PackedChecker {
  const cells = cellsOf(readout);
  // A received readout still reads its own array.
  if (transfer && !packed.has(readout)) transfer.push(cells.buffer as ArrayBuffer);
  const { ok, reason, source, psf, pitch } = readout;
  return { $checker: 1, cells, readout: { ok, source, ...(reason && { reason }), ...(psf && { psf }), ...(pitch && { pitch }) } };
}

/** Frozen, so a view reads it without a proxy per cell. */
export function unpackChecker({ readout, cells: data }: PackedChecker): CheckerReadout {
  let cells: CheckerCell[] | undefined;
  const result = Object.freeze(Object.defineProperty({ ...readout } as CheckerReadout, "cells", {
    enumerable: true, get: () => (cells ??= Object.freeze(unpackCells(data)) as CheckerCell[]),
  }));
  packed.set(result, data);
  return result;
}

const isPacked = (value: unknown): value is PackedChecker => !!value && (value as PackedChecker).$checker === 1;
const mapValues = (values: Values, map: (value: unknown) => unknown): Values =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, map(value)]));

export const createCheckerPacker = () => (values: Values, transfer?: ArrayBuffer[]): Values =>
  mapValues(values, value => (value ? packChecker(value as CheckerReadout, transfer) : value));
export const createCheckerUnpacker = () => (values: Values): Values =>
  mapValues(values, value => (isPacked(value) ? unpackChecker(value) : value));
export function createCheckerEyeMerger() {
  const unpack = createCheckerUnpacker();
  return (previous: CheckerEyes, patch: Values): CheckerEyes => ({ ...previous, ...unpack(patch) });
}

/** How many cells it has, without taking them apart. */
export function checkerCells(readout: CheckerReadout): number {
  const data = packed.get(readout);
  if (!data) return readout.cells.length;
  let count = 0;
  for (let at = 0; at < data.length; at += HEADER + 2 * data[at + HEADER - 1]!) count++;
  return count;
}

/** The outline of every cell as one SVG path, to a tenth of a pixel. */
export function checkerOutline(readout: CheckerReadout): string {
  const data = cellsOf(readout);
  const px = (v: number) => Math.round(v * 10) / 10;
  let path = "";
  for (let at = 0; at < data.length; ) {
    const vertices = data[at + HEADER - 1]!;
    at += HEADER;
    for (let i = 0; i < vertices; i++) path += `${i ? "L" : "M"}${px(data[at + 2 * i]!)} ${px(data[at + 2 * i + 1]!)}`;
    path += "Z";
    at += 2 * vertices;
  }
  return path;
}
