import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { createLinearGridReader, readLinearGrid } from "@orchestrator/chip-grid-reader";
import { columns, linearPayloadFixture, rows } from "./fixtures/chip-grid/linear-payload";

function captured(name: string) {
  const data = gunzipSync(readFileSync(new URL(`./fixtures/chip-grid/${name}.gray.gz`, import.meta.url)));
  return { data, width: 1440, height: 1080, channels: 1 };
}

test("reuses detected paths while fitting amplitudes from the current camera raster", () => {
  const reader = createLinearGridReader();
  const image = captured("154425-left");
  const first = reader.read(image);
  expect(first.aligned).toBe(true);
  const repeated = reader.read(image);
  expect(repeated.rows).toEqual(first.rows);

  // Perturb one visible, lit cell, keeping the lattice and illumination levels.
  const row = first.traceRows!.find(row => row.confidences.some((v, i) => v > .9 && row.valid![i]))!;
  const column = row.confidences.findIndex((v, i) => v > .9 && row.valid![i]);
  const data = new Uint8Array(image.data);
  const [a, b] = row.sampling!.boundaries.slice(column, column + 2);
  for (let i = Math.ceil(a + 4); i < b - 4; i++) {
    const { x, y } = row.path![i];
    data[Math.round(y) * image.width + Math.round(x)] = 0;
  }
  const updated = reader.read({ ...image, data });
  expect(updated.traceRows![row.sourceTrace!].path).toBe(row.path);
  expect(updated.traceRows![row.sourceTrace!].confidences[column]).toBeLessThan(row.confidences[column] - .25);
});

test("reacquires an abrupt observed layout change and invalidates on a blank frame", () => {
  const reader = createLinearGridReader();
  const source = captured("154425-left"), jumped = captured("2359-right");
  const first = reader.read(source), expected = readLinearGrid(jumped);
  expect(first.rows.length).not.toBe(expected.rows.length);
  const updated = reader.read(jumped);
  expect(updated).toEqual(expected);
  expect(reader.read({ ...jumped, data: new Uint8Array(jumped.data.length) }).status).toBe("unresolved");
  expect(reader.read(source)).toEqual(first);
});

test("uses max color channels and ignores alpha on cold and cached reads", () => {
  const mono = captured("154425-right");
  const data = new Uint8Array(mono.data.length * 4 + 1).subarray(1);
  for (let i = 0; i < mono.data.length; i++) {
    data[i * 4 + i % 3] = mono.data[i];
    data[i * 4 + 3] = 255;
  }
  const expected = readLinearGrid(mono);
  const reader = createLinearGridReader();
  const rgba = { ...mono, channels: 4, data };
  expect(reader.read(rgba)).toEqual(expected);
  expect(reader.read(rgba).rows).toEqual(expected.rows);
});

test("uses projected scan direction as a hint and recovers when it contradicts the image", () => {
  const image = captured("154425-left");
  const expected = readLinearGrid(image), axis = expected.geometry!.axis!;
  const hinted = createLinearGridReader().read(image, axis);
  expect(hinted).toEqual(expected);
  const wrongAxis = { x: axis.y, y: -axis.x };
  expect(createLinearGridReader().read(image, wrongAxis)).toEqual(expected);
});

test("reuses the observed lattice across a different payload and rejects a shifted clock", () => {
  const first = linearPayloadFixture(0x12345678), next = linearPayloadFixture(0x42abcdef);
  const reader = createLinearGridReader();
  const acquired = reader.read(first.image);
  const updated = reader.read(next.image);
  expect(acquired.aligned).toBe(true);
  expect(updated.traceRows![10].path).toBe(acquired.traceRows![10].path);
  let agreement = 0;
  for (const row of updated.traceRows!) {
    const dy = Math.round((row.path![700].y - 79) / 41);
    if (dy < 0 || dy >= rows) continue;
    for (let c = 0; c < row.confidences.length; c++) {
      const bounds = row.sampling!.boundaries;
      const center = row.path![Math.round((bounds[c] + bounds[c + 1]) / 2)];
      if (!center || !row.valid![c]) continue;
      const dx = Math.floor((center.x - 118) / 38);
      if (dx < 0 || dx >= columns) continue;
      agreement += (row.confidences[c] > .5) === next.bits[dy][dx] ? 1 : 0;
    }
  }
  expect(agreement).toBeGreaterThan(rows * columns * .97);
  const shifted = reader.read(linearPayloadFixture(0x42abcdef, 15).image);
  expect(shifted.aligned).toBe(true);
  expect(shifted.traceRows![10].path).not.toBe(acquired.traceRows![10].path);
});

test("keeps separate linear geometry for target slots and invalidates image revisions", async () => {
  const { createRingKernel } = await import("@orchestrator/ring-kernel");
  const { makeMat } = await import("@lib/mat");
  const image = captured("154425-right");
  const mat = makeMat(image.data, [image.height, image.width], image.channels);
  const kernel = createRingKernel({ enabled: true });
  const readTarget = (targetSlot: string, imageRevision: number, seq: number) => {
    kernel.setParams({ roles: { R: { enabled: true, scanMode: "triangle", targetSlot, imageRevision } } });
    const result = kernel.process({ R: { mat, seq } });
    return (result!.values.R as { grid: ReturnType<typeof readLinearGrid> }).grid;
  };
  try {
    const first = readTarget("first", 1, 1);
    const second = readTarget("second", 1, 2);
    expect(second.traceRows![0].path).not.toBe(first.traceRows![0].path);
    expect(readTarget("first", 1, 3).traceRows![0].path).toBe(first.traceRows![0].path);
    expect(readTarget("first", 2, 4).traceRows![0].path).not.toBe(first.traceRows![0].path);
  } finally {
    kernel.dispose();
  }
});
