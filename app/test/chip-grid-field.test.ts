import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { createLinearGridReader, readLinearGrid } from "@orchestrator/chip-grid-reader";
import { chipGridDecoderCells } from "@lib/chip-grid-geometry";

function captured(name: string) {
  const data = gunzipSync(readFileSync(new URL(`./fixtures/chip-grid/${name}.gray.gz`, import.meta.url)));
  return { data, width: 1440, height: 1080, channels: 1 };
}

function contains(polygon: { x: number; y: number }[], x: number, y: number) {
  let side = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const cross = Math.sign((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x));
    if (cross && side && cross !== side) return false;
    side ||= cross;
  }
  return true;
}

test("retains real dark chips without creating traces in gaps between LED carriers", () => {
  const image = captured("1123-black-separators-right");
  const result = readLinearGrid(image);
  expect(result.aligned).toBe(true);
  const tracks = result.traceRows!;
  const { data, width } = image;
  for (const y of [60, 80, 950, 980]) {
    // These rows lie outside the modulated target. Every visible carrier is
    // lit here. Find the independent native-intensity maxima, not grid cells.
    const peaks: number[] = [];
    for (let x = 120; x < 1320; x++) {
      const i = y * width + x;
      if (data[i] >= 150 && data[i] >= data[i - 1] && data[i] > data[i + 1]) peaks.push(x);
    }
    const centers = tracks.map(({ path }) => path!.reduce((a, b) =>
      Math.abs(a.y - y) <= Math.abs(b.y - y) ? a : b).x).filter(x => x >= 120 && x < 1320);
    expect(peaks).toHaveLength(59);
    expect(centers).toHaveLength(peaks.length);
    expect(peaks.every(peak => centers.filter(x => Math.abs(x - peak) < 4).length === 1)).toBe(true);
  }
  const cells = chipGridDecoderCells(result);
  for (const [y, bright] of [[151, true], [190, false], [219, true]] as const) {
    const cell = cells.reduce((a, b) => Math.hypot(a.center.x - 230, a.center.y - y) <
      Math.hypot(b.center.x - 230, b.center.y - y) ? a : b);
    expect(Math.abs(cell.center.x - 230)).toBeLessThan(4);
    expect(result.rows[cell.row].valid![cell.column]).toBe(true);
    const value = result.rows[cell.row].confidences[cell.column];
    if (bright) expect(value).toBeGreaterThan(.5);
    else expect(value).toBeLessThan(.15);
  }
});

test.each([
  { name: "1123-95m-tight-qr-right", finderX: 625, finderY: 268, maxRowError: 7 },
  { name: "1123-95m-tinted-qr-right", finderX: 626.5, finderY: 264.5, maxRowError: 9 },
])("recovers the shared optical clock in $name", ({ name, finderX, finderY, maxRowError }) => {
  const image = captured(name);
  const reader = createLinearGridReader();
  const result = reader.read(image);
  expect(result.aligned).toBe(true);
  expect(Math.abs(result.geometry!.transverseSpacing! - 6.05)).toBeLessThan(.15);
  const cells = chipGridDecoderCells(result);
  const seen = new Set<string>();
  let correct = 0;
  for (const [originRow, originColumn] of [[0, 0], [0, 22], [22, 0]]) {
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const row = originRow + y, column = originColumn + x;
      // Independent visible finder centers in the saved raster establish
      // these positions. The reader receives only its raw pixels.
      const cx = finderX + 6 * (column - 3) - 9 * (row - 3) / 22;
      const cy = finderY + 400 * (row - 3) / 22;
      const cell = cells.find(({ polygon }) => contains(polygon, cx, cy))!;
      expect(cell).toBeDefined();
      expect(Math.abs(cell.center.x - cx)).toBeLessThan(2.5);
      expect(Math.abs(cell.center.y - cy)).toBeLessThan(maxRowError);
      const track = result.rows[cell.row];
      expect(track.valid![cell.column]).toBe(true);
      const lights = Math.max(Math.abs(y - 3), Math.abs(x - 3)) === 2;
      if ((track.confidences[cell.column] > .5) === lights) correct++;
      seen.add(`${cell.row}:${cell.column}`);
    }
  }
  expect(seen.size).toBe(147);
  expect(correct).toBeGreaterThanOrEqual(140);
  const cached = reader.read(image);
  expect(cached.traceRows![0].path).toBe(result.traceRows![0].path);
  expect(cached.rows).toEqual(result.rows);
});

test("keeps a uniformly dark run dark in a cached dense grid", () => {
  const image = captured("1123-95m-tight-qr-right");
  const reader = createLinearGridReader();
  expect(reader.read(image).aligned).toBe(true);
  const dark = new Uint8Array(image.data);
  for (let y = 406; y < 508; y++) for (let x = 540; x < 824; x++) {
    dark[y * image.width + x] = 25 + (x * 17 + y * 7) % 4;
  }
  const withDarkRun = reader.read({ ...image, data: dark });
  const interior = chipGridDecoderCells(withDarkRun).filter(({ center, row, column }) =>
    center.y >= 427 && center.y <= 486 && center.x > 608 && center.x < 767 &&
    withDarkRun.rows[row].valid![column]);
  expect(interior.length).toBeGreaterThan(75);
  expect(interior.every(({ row, column }) => withDarkRun.rows[row].confidences[column] < .5)).toBe(true);
});

test("rejects a coarse fit supported only by a small fraction of the bright raster", () => {
  const image = captured("1123-unresolved-coarse-qr-right");
  const result = readLinearGrid(image);
  expect(result.status).toBe("unresolved");
  expect(result.rows).toEqual([]);
});

test("recovers a single row and column indexing for the compact 170 m strip", () => {
  const image = captured("1123-170m-compact-qr-right");
  const reader = createLinearGridReader();
  const result = reader.read(image);
  expect(result.aligned).toBe(true);
  expect(Math.abs(result.geometry!.transverseSpacing! - 3.38)).toBeLessThan(.15);
  const cells = chipGridDecoderCells(result);
  const offsets = new Set<string>();
  let correct = 0;
  for (const [originRow, originColumn] of [[0, 0], [0, 22], [22, 0]]) {
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const row = originRow + y, column = originColumn + x;
      // Native finder centers and their two directions were registered from
      // the source photo independently of the decoder.
      const cx = 727.9 + 74.3 * (column - 3) / 22 - 1.7 * (row - 3) / 22;
      const cy = 416 + 89.9 * (row - 3) / 22 - 2.1 * (column - 3) / 22;
      const cell = cells.find(({ polygon }) => contains(polygon, cx, cy))!;
      expect(cell).toBeDefined();
      const track = result.rows[cell.row];
      expect(track.valid![cell.column]).toBe(true);
      const lights = Math.max(Math.abs(y - 3), Math.abs(x - 3)) === 2;
      if ((track.confidences[cell.column] > .5) === lights) correct++;
      offsets.add(`${cell.row - row}:${cell.column - column}`);
    }
  }
  expect(offsets.size).toBe(1);
  expect(correct).toBeGreaterThanOrEqual(120);
  expect(cells.some(({ center, row, column }) => center.y < 200 && !result.rows[row].valid![column])).toBe(true);
  const cached = reader.read(image);
  expect(cached.traceRows![0].path).toBe(result.traceRows![0].path);
  expect(cached.rows).toEqual(result.rows);
});
