import { expect, test } from "vitest";
import { createLinearGridReader, readLinearGrid } from "@orchestrator/chip-grid-reader";
import { trackSweepClock } from "@lib/chip-grid-sweep";

test("follows compressed scan ends across a missing transition", () => {
  const response = new Float64Array(800).fill(1);
  const boundaries = [60];
  for (let i = 0; i < 34; i++) {
    boundaries.push(boundaries[i] + Math.min(24, 10 + 2*i, 10 + 2*(33-i)));
  }
  boundaries.forEach((y, i) => {
    if (i !== 18) for (let dy = -3; dy <= 3; dy++) response[y+dy] += 4 - Math.abs(dy);
  });
  expect(trackSweepClock(response)?.map(Math.round)).toEqual(boundaries);
  expect(trackSweepClock(new Float64Array(800))).toBeUndefined();
});

// Independent random data on a bright, bowed array with a sloping background.
function sweep(dx = 0, dy = 0, rawSeed?: number) {
  const width = 720, height = 680;
  const data = new Uint8Array(width*height);
  const edges = [68 + dy];
  for (let i = 0; i < 26; i++) edges.push(edges[i] + Math.min(24, 10 + 2*i, 10 + 2*(25-i)));
  let state = rawSeed ?? 0x31415926;
  const bits = Array.from({length: 26}, () => Array.from({length: 60}, (_, col) => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (rawSeed === undefined && (col < 17 || col >= 43)) || !!(state & 1);
  }));
  for (let y = 0; y < height; y++) {
    const row = edges.findIndex(e => y < e) - 1;
    const x0 = 65 + dx + 4*(y/height-.5)**2;
    for (let x = 0; x < width; x++) {
      const c = Math.round((x-x0)/10);
      const active = y > 32 && y < height-32 && c>=0 && c<60 && (row<0 ? rawSeed === undefined : bits[row][c]);
      const ridge = Math.exp(-((x-x0-10*c)**2)/4);
      data[y*width+x] = Math.round(52 + y*.065 + (active ? ridge*(60+20*Math.cos(c)) : 0));
    }
  }
  return {image:{data,width,height,channels:1}, bits, edges};
}

test("shares amplitude and geometry between cold and streaming reads, then tracks a sub-cell shift", () => {
  const reader = createLinearGridReader();
  const first = sweep(), moved = sweep(3,5);
  const initial = reader.read(first.image);
  expect(initial.reason).toContain("Tracked local optical pitch");
  const cached = reader.read(first.image);
  expect(cached.traceRows![0].path).toBe(initial.traceRows![0].path);
  expect(cached.rows).toEqual(initial.rows);
  const result = reader.read(moved.image);
  expect(result.traceRows![0].path).not.toBe(initial.traceRows![0].path);
  expect(result.rows).toEqual(readLinearGrid(moved.image).rows);
  let observed = 0, correct = 0;
  for (const row of result.rows) {
    row.path!.forEach(({x,y}, c) => {
      const r = moved.edges.findIndex(e => y < e) - 1;
      const led = Math.round((x-68)/10);
      if (r < 0 || led < 17 || led >= 43 || !row.valid![c]) return;
      observed++;
      if ((row.confidences[c] > .5) === moved.bits[r][led]) correct++;
    });
  }
  expect(observed).toBe(26*26);
  expect(correct/observed).toBeGreaterThan(.98);
  expect(reader.read({...moved.image,data:new Uint8Array(moved.image.data.length)}).aligned).toBeFalsy();
});

test("the live kernel and an ordered offline replay publish identical camera cells", async () => {
  const { createRingKernel } = await import("@orchestrator/ring-kernel");
  const { makeMat } = await import("@lib/mat");
  const live = createRingKernel({ enabled: true });
  live.setParams({ roles: { R: { enabled: true, scanMode: "triangle" } } });
  const offline = createLinearGridReader();
  try {
    const still = sweep().image;
    const frames = [still, still, sweep(3,5).image];
    for (const [seq, image] of frames.entries()) {
      const mat = makeMat(image.data, [image.height, image.width], image.channels);
      const result = live.process({ R: { mat, seq } })!;
      const { grid } = result.values.R as { grid: ReturnType<typeof readLinearGrid> };
      const replay = offline.read(image);
      expect(grid.aligned).toBe(true);
      expect(grid.geometry).toEqual(replay.geometry);
      expect(grid.rows).toEqual(replay.rows);
    }
  } finally {
    live.dispose();
  }
});

test("reads changing unframed rectangular buffers with no prescribed bits or lit margins", () => {
  const reader = createLinearGridReader();
  for (const seed of [0x31415926, 0x12345678]) {
    const { image, edges, bits } = sweep(0, 0, seed);
    const grid = reader.read(image);
    // Score by camera position only after detection. Count missing cells as errors.
    const correct = new Set<number>();
    for (const row of grid.rows) row.path!.forEach(({x, y}, column) => {
      const r = edges.findIndex(boundary => y < boundary) - 1;
      const c = Math.round((x - 65 - 4*(y/image.height-.5)**2)/10);
      if (!row.valid![column] || bits[r]?.[c] === undefined) return;
      if ((row.confidences[column] > .5) === bits[r][c]) correct.add(r*60 + c);
    });
    expect(correct.size/(26*60), grid.reason).toBeGreaterThan(.95);
  }
});

test("switching a live slot between original and adaptive preserves offline parity", async () => {
  const { createRingKernel } = await import("@orchestrator/ring-kernel");
  const { makeMat } = await import("@lib/mat");
  const { chipGridCellFootprint, chipGridCellRegion } = await import("@lib/chip-grid-geometry");
  const { createDecoderResultPacker, createDecoderResultUnpacker } = await import("@lib/decoder-transport");
  const pack = createDecoderResultPacker(), unpack = createDecoderResultUnpacker();
  const live = createRingKernel({ enabled: true });
  const { image } = sweep();
  const mat = makeMat(image.data, [image.height, image.width], 1);
  let seq = 0;
  try {
    for (const algorithm of ["original", "adaptive", "original"] as const) {
      live.setParams({ roles: { L: { enabled: true, scanMode: "sawtooth", algorithm } } });
      const reference = readLinearGrid(image, algorithm);
      for (let k = 0; k < 2; k++) {
        const result = live.process({ L: { mat, seq: ++seq } })!;
        const transfer: ArrayBuffer[] = [];
        const received = unpack(structuredClone(pack(result.values, transfer), { transfer }));
        const { grid, source } = received.L as { grid: typeof reference; source: { algorithm: string } };
        expect(source.algorithm).toBe(algorithm);
        expect(grid.rows).toEqual(reference.rows);
        const step = grid.traceRows![0].sampling!.sweepStep;
        expect(!!step).toBe(algorithm === "adaptive");
        const r = grid.rows.length >> 1, c = grid.rows[r].confidences.length >> 1;
        const region = chipGridCellRegion(grid,r,c)!;
        expect(chipGridCellFootprint(grid,r,c)).toEqual(chipGridCellFootprint(reference,r,c));
        if (step) {
          expect(grid.traceRows![0].path!.length).toBeLessThan(image.height / 10);
          expect(new Set(region.samplePixels!.map(p => p.x)).size).toBeGreaterThanOrEqual(7);
          expect(region.samplePixels!.every(p => p.y >= region.path[0].y && p.y <= region.path.at(-1)!.y)).toBe(true);
        }
      }
    }
  } finally {
    live.dispose();
  }
});
