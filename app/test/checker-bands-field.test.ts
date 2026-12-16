// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { createCheckerReader } from "@orchestrator/checker-kernel";

function crop(name: string, left: number, top: number, width: number, height: number) {
  const raw = gunzipSync(readFileSync(new URL(`./fixtures/checker/${name}.gray.gz`, import.meta.url)));
  const data = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const stamp = (seq: number) => ({ originX: left, originY: top, seq, seqExact: String(seq) });
  return { image: { data, width, height, channels: 1 }, stamp };
}

const mala = () => crop("outdoor-58m-200us-right", 380, 42, 520, 988);
const reduced = () => crop("outdoor-95m-200us-right", 505, 28, 360, 1012);
const unresolved = () => crop("outdoor-95m-2500us-right", 505, 28, 360, 1012);
const options = { contextId: "field/right", trajectory: { scanAxis: { x: 0, y: 1 } } };

test.each([
  { field: mala, label: "58 m", rowPitch: 96, columnPitch: 4.87, minCells: 390,
    witnesses: [[731.799, 162.147], [607.608, 536.068], [683.520, 832.226]] },
  { field: reduced, label: "95 m", rowPitch: 37, columnPitch: 3.02, minCells: 970,
    witnesses: [[775.160, 75.635], [692.742, 555.786], [679.196, 999.734]] },
])("measures staggered field centers at $label", ({ field, rowPitch, columnPitch, minCells, witnesses }) => {
  const { image, stamp } = field();
  const reader = createCheckerReader();
  const result = reader.read(image, options, stamp(1));
  expect(result.ok).toBe(true);
  expect(Math.abs(result.pitch!.row - rowPitch)).toBeLessThan(3);
  expect(Math.abs(result.pitch!.column - columnPitch)).toBeLessThan(.3);
  expect(result.cells.length).toBeGreaterThanOrEqual(minCells);
  expect(new Set(result.cells.map(c => `${c.row}:${c.column}`)).size).toBe(result.cells.length);
  expect(new Set(result.cells.map(c => (c.row + c.column) % 2)).size).toBe(1);
  const { originX, originY } = result.source;
  for (const [x, y] of witnesses) {
    expect(result.cells.some(({ center }) =>
      Math.abs(center.x + originX - x) < 1.5 && Math.abs(center.y + originY - y) < 5)).toBe(true);
  }

  const first = result.cells[Math.floor(result.cells.length / 2)];
  const selected = reader.read(image, { ...options, selectedCell: first, selectedLayoutId: result.source.layoutId }, stamp(2));
  expect(selected.source).toMatchObject({ layoutId: result.source.layoutId, seqExact: "2", originX, originY });
  const detail = selected.selected!.crop;
  const start = detail.y * image.width + detail.x;
  expect(detail.pixels.subarray(0, detail.width)).toEqual(image.data.subarray(start, start + detail.width));
});

test("does not reuse an acquired checker after separable pulse origins disappear", () => {
  const reader = createCheckerReader();
  const { image, stamp } = reduced();
  const before = reader.read(image, options, stamp(1));
  expect(before.ok).toBe(true);
  const merged = unresolved();
  const after = reader.read(merged.image, options, merged.stamp(2));
  expect(after).toMatchObject({ ok: false, cells: [], source: { seqExact: "2" } });
  expect(after.source.layoutId).toBeGreaterThan(before.source.layoutId);
  const recovered = reader.read(image, options, stamp(3));
  expect(recovered.ok).toBe(true);
  expect(recovered.source.layoutId).toBeGreaterThan(after.source.layoutId);
});

test("preserves a selected band under read noise and invalidates it after one transverse repeat of motion", () => {
  const reader = createCheckerReader();
  const { image, stamp } = reduced();
  const first = reader.read(image, options, stamp(1));
  expect(first.ok).toBe(true);
  const center = first.cells.reduce((best, cell) => Math.hypot(cell.center.x - 180, cell.center.y - 500) <
    Math.hypot(best.center.x - 180, best.center.y - 500) ? cell : best);
  const selected = { ...options, selectedCell: center, selectedLayoutId: first.source.layoutId };
  let seed = 12345;
  const noisy = image.data.map(value => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.max(0, Math.min(255, value + (seed >>> 24) % 5 - 2));
  });
  const repeated = reader.read({ ...image, data: noisy }, selected, stamp(2));
  expect(repeated.source.layoutId).toBe(first.source.layoutId);
  expect(repeated.selected).toBeDefined();

  const translated = new Uint8Array(image.data.length);
  const repeat = 6;
  for (let row = 0; row < image.height; row++) {
    const start = row * image.width;
    translated.set(image.data.subarray(start, start + image.width - repeat), start + repeat);
  }
  const moved = reader.read({ ...image, data: translated }, selected, stamp(3));
  expect(moved.ok).toBe(true);
  expect(moved.source.layoutId).toBeGreaterThan(first.source.layoutId);
  expect(moved.selected).toBeUndefined();
});

test("reacquires when illumination grows beyond the tracked field", () => {
  const reader = createCheckerReader();
  const { image, stamp } = reduced();
  const partial = image.data.slice();
  const edge = 175;
  for (let row = 0; row < image.height; row++) {
    partial.fill(4, row * image.width + edge, (row + 1) * image.width);
  }
  const before = reader.read({ ...image, data: partial }, options, stamp(1));
  expect(before.ok).toBe(true);
  expect(Math.max(...before.cells.map(c => c.center.x))).toBeLessThan(edge);
  const after = reader.read(image, options, stamp(2));
  expect(after.ok).toBe(true);
  expect(Math.max(...after.cells.map(c => c.center.x))).toBeGreaterThan(edge + 100);
});
