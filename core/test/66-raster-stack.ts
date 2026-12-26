// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
//
// Exercise the native brick and SHM output with a synthetic camera. No rig.

import { attachBrick, detachBrick, createSource, releaseSource, advertise, drop, close } from "./support/bricks.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Aravis, Pipe, Testing, __origin__ } from "core";

const require = createRequire(import.meta.url);
type ReadResult = { seq: bigint; originX: number; originY: number; meta: { deviceTimestamp: bigint } };
const reader = require(join(dirname(__origin__), `${basename(__origin__, ".node")}-shm-reader.node`)) as {
  open(name: string): object;
  readInto(handle: object, destination: ArrayBuffer, lastSeq: bigint): ReadResult | { closed: true } | null;
  close(handle: object): void;
};

const source = "test/raster-stack/source";
const pipe = "test/raster-stack/result";
const width = 200;
const height = 48;
const stride = width * 4;
const bytesPerFrame = height * stride;
const intervalsNs = [10_000_000n, 10_000_000n, 17_000_000n];
const pulseWidthsUs = [8_000, 8_000, 4_000];

assert.equal(createSource(source), true);
const spec = { id: pipe, width, height, stride, bytesPerFrame, channels: 4, pixelFormat: "RGBA8", dtype: "U8", ringDepth: 4 } as const;
advertise(spec);
assert.throws(() => attachBrick("raster-stack", pipe, {
  inputs: [source], params: { intervalsNs, pulseWidthsUs: [], ambient: true },
}), /pulseWidthsUs/);
for (const batches of [[0, 1], [0, 1, 1], [0, 1, 3]])
  assert.throws(() => attachBrick("raster-stack", pipe, {
    inputs: [source], params: { intervalsNs, pulseWidthsUs, batches, ambient: true },
  }), /batches/);

let connection: ReturnType<typeof Pipe.connect> | undefined;
let handle: object | undefined;
let sequence = 0n;
const destination = new ArrayBuffer(bytesPerFrame);

async function attach(gaps: bigint[], widths: number[], ambient: boolean, batches?: number[]) {
  if (handle && connection) {
    reader.close(handle);
    Pipe.disconnect(pipe, connection.epoch);
    detachBrick(pipe);
    close(pipe);
    drop(pipe);
    advertise(spec);
  }
  assert.equal(attachBrick("raster-stack", pipe, {
    inputs: [source], params: { intervalsNs: gaps, pulseWidthsUs: widths, ambient, ...(batches && { batches }) },
  }), true);
  connection = Pipe.connect(pipe);
  handle = reader.open(connection.shmName);
  sequence = 0n;
  await delay(100);
}

async function pushAndRead(ms: number, buffer: Uint8Array, originX = 0) {
  const deviceTimestamp = BigInt(Math.round(ms * 1_000_000));
  assert.equal(Testing.pushFrame(source, { buffer, width, height, originX, originY: 2, deviceTimestamp }), true);
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const result = reader.readInto(handle!, destination, sequence);
    if (result && !("closed" in result)) {
      sequence = result.seq;
      assert.equal(result.meta.deviceTimestamp, deviceTimestamp);
      assert.equal(result.originX, originX);
      assert.equal(result.originY, 2);
      return new Uint8Array(destination);
    }
    await delay(2);
  }
  assert.fail(`Exposure at ${ms} ms never reached the raster stack`);
}
async function check(ms: number, baseline: number, spot: number, expected: number[],
                     expectedBaseline: number, originX = 0) {
  const buffer = Uint8Array.from({ length: bytesPerFrame }, (_, index) =>
    index % 4 === 3 ? 253 : baseline + (Math.floor(index / 4) === spot ? 60 : 0));
  const output = await pushAndRead(ms, buffer, originX);
  assert.deepEqual([output[0], output[4], output[8]], expected);
  assert.deepEqual([...output.subarray(12, 16)], [expectedBaseline, expectedBaseline, expectedBaseline, 253]);
}

try {
  await attach(intervalsNs, pulseWidthsUs, true);
  // Start in the middle of a raster and observe the nonuniform wrap.
  await check(100, 40, 1, [40, 100, 40], 40);
  await check(110, 20, 2, [40, 100, 80], 40);
  await check(127, 40, 0, [60, 60, 60], 0);
  await check(137, 40, 1, [60, 60, 60], 0);
  // Drop the short batch. No signal from the old window should survive.
  await check(164, 40, 0, [100, 40, 40], 40);
  await check(174, 40, 1, [100, 100, 40], 40);
  await check(184, 20, 2, [60, 60, 60], 0);
  await check(201, 40, 0, [100, 40, 40], 40, 1);

  await attach(intervalsNs, pulseWidthsUs, false);
  await check(300, 40, 0, [100, 40, 40], 40);
  await check(310, 40, 1, [100, 100, 40], 40);
  await check(320, 20, 2, [100, 100, 80], 40);

  // Exposure widths can differ even when batch starts are equally spaced.
  await attach([10_000_000n, 10_000_000n, 10_000_000n], pulseWidthsUs, true);
  await check(340, 40, 0, [100, 40, 40], 40);
  await check(350, 40, 1, [100, 100, 40], 40);
  await check(360, 20, 2, [60, 60, 40], 0);

  // A tiny flyback does not reduce the jitter budget to sub-microseconds.
  await attach([10_000_000n, 10_000_000n, 10_001_000n], pulseWidthsUs, true);
  await check(370, 40, 0, [100, 40, 40], 40);
  await check(380.008, 40, 1, [100, 100, 40], 40);
  await check(390.003, 20, 2, [60, 60, 40], 0);
  await check(400.013, 40, 0, [60, 60, 40], 0);

  await attach([37_000_000n], [24_000], true);
  await check(400, 40, 1, [0, 60, 0], 0);
  await attach([37_000_000n], [24_000], false);
  await check(500, 40, 1, [40, 100, 40], 40);

  // A spot straddles the shutter boundary. The rolling window must also
  // join the oldest/newest pair, without combining non-neighbor rows.
  for (const ambient of [false, true]) {
    const bg = ambient ? 0 : 40;
    await attach([10_000_000n, 10_000_000n, 10_000_000n, 17_000_000n],
                 [8000, 8000, 8000, 8000], ambient);
    await check(600, 40, 0, [100, 40, 40], 40);
    await check(610, 40, 0, [100, 40, 40], 40);
    await check(620, 40, 2, [100, 40, 100], 40);
    await check(630, 40, 1, [bg + 120, bg + 60, bg + 60], bg);
    await check(647, 40, 0, [bg + 120, bg + 60, bg + 60], bg);
    await check(657, 40, 1, [bg + 60, bg + 60, bg + 60], bg);
    // Dropped frames invalidate both sides of the seam.
    await check(677, 40, 2, [40, 40, 100], 40);
    await attach([10_000_000n, 17_000_000n], [8000, 8000], ambient);
    await check(700, 40, 0, [100, 40, 40], 40);
    await check(710, 40, 0, [bg + 120, bg, bg], bg);
    await attach([10_000_000n, 32_000_000n], [8000, 8000], ambient);
    await check(800, 40, 0, [100, 40, 40], 40);
    await check(810, 40, 0, [bg + 120, bg, bg], bg);
    await check(842, 40, 0, [bg + 120, bg, bg], bg);
    await check(852, 40, 0, [bg + 120, bg, bg], bg);
    await check(884, 40, 0, [bg + 120, bg, bg], bg);
  }
  // Even batches in one frame, odd in the next: batches 0 and 1 are neighbors
  // two exposures apart, and share the light on their seam.
  await attach([10_000_000n, 10_000_000n, 10_000_000n, 17_000_000n], Array(4).fill(8000), false, [0, 2, 1, 3]);
  await check(600, 40, 0, [100, 40, 40], 40);
  await check(610, 40, 2, [100, 40, 100], 40);
  await check(620, 40, 0, [100, 40, 100], 40);
  await check(630, 40, 1, [160, 100, 100], 40);
  await check(647, 40, 0, [160, 100, 100], 40);
  await check(657, 40, 2, [160, 100, 100], 40);

  const alternating = Array<bigint>(10).fill(10_000_000n);
  alternating[9] = 17_000_000n;
  await attach(alternating, Array(10).fill(8000), false, [0, 2, 4, 6, 8, 1, 3, 5, 7, 9]);
  for (let i = 0; i < 20; ++i) {
    const frame = new Uint8Array(bytesPerFrame);
    frame[(i % 10) * 4] = 60;
    const output = await pushAndRead(700 + i * 10 + (i >= 10 ? 7 : 0), frame);
    if (i >= 9) assert.deepEqual(Array.from({ length: 10 }, (_, k) => output[k * 4]), Array(10).fill(60), `step ${i}`);
  }

  // A shared row with a 40% shutter dip, measured from the horizontal
  // shoulders. The isolated dark feature must survive gain correction.
  for (const n of [4, 10]) {
    const gaps = Array<bigint>(n).fill(10_000_000n);
    gaps[n-1] = 32_000_000n;
    await attach(gaps, Array(n).fill(9700), true);
    for (let i = 0; i <= n+2; ++i) {
      const buffer = Buffer.alloc(bytesPerFrame);
      const ms = 1000 + i * 10 + (i >= n ? 22 : 0);
      for (let y = 0; y < height; ++y) {
        const value = (i === 2 && y < 24) || (i === 3 && y > 24) ? 100 : (i === 2 || i === 3) && y === 24 ? 30 : 0;
        buffer.fill(value, y * stride, (y + 1) * stride);
      }
      buffer[24 * stride + 4] = 0;
      const output = await pushAndRead(ms, buffer);
      if (i === n+1) {
        assert.equal(output[24 * stride], 100);
        assert.equal(output[24 * stride + 4], 0);
      }
      if (i === n+2) assert.equal(output[24 * stride], 30);
    }
  }
  // A phase-anchor move shifts the next exposure off the cadence wherever it
  // lands, the flyback included: the stack restarts from that frame.
  await attach([60_000_000n, 60_000_000n, 38_000_000n], [59000, 59000, 16000], false);
  await check(2000, 0, 0, [60, 0, 0], 0);
  await check(2060, 0, 1, [60, 60, 0], 0);
  await check(2120, 0, 2, [60, 60, 60], 0);
  await check(2158.3, 0, 0, [60, 0, 0], 0);
  await check(2218.3, 0, 1, [60, 60, 0], 0);

  // A large raster may start anywhere, including on its short exposure.
  // One dim batch must never become the long exposures' ambient floor.
  for (const start of [0, 4, 6, 7, 8]) {
    const gaps = Array<bigint>(9).fill(40_000_000n);
    gaps[8] = 33_000_000n;
    await attach(gaps, [...Array(8).fill(39_000), 9750], true);
    let ms = 2300;
    for (let i = 0; i < 19; ++i) {
      const phase = (start + i) % 9;
      const baseline = phase === 8 ? 10 : 41;
      const frame = new Uint8Array(bytesPerFrame).fill(baseline);
      frame[phase * 4] += 60;
      const output = await pushAndRead(ms, frame);
      if (i >= 8) {
        assert.equal(output[40], 0, `ambient at start ${start}, step ${i}`);
        for (let k = 0; k < 9; ++k)
          assert.equal(output[k * 4], 60, `band ${k} at start ${start}, step ${i}`);
      }
      ms += Number(gaps[phase]) / 1e6;
    }
  }

  // Exercise all 256 slots and eviction of the first band across flyback.
  const full = Array<bigint>(256).fill(8_000_000n);
  full[255] = 30_000_000n;
  await attach(full, Array(256).fill(7700), true);
  await check(1000, 40, 0, [100, 40, 40], 40);
  for (let i = 1; i < 256; ++i)
    await check(1000 + i * 8, 40, i, [60, 60, i > 1 ? 60 : 0], i >= 3 ? 60 : 0);
  await check(3070, 40, 4, [0, 60, 60], 60);
  await check(3086, 40, 2, [40, 40, 100], 40);
} finally {
  if (handle && connection) {
    reader.close(handle);
    Pipe.disconnect(pipe, connection.epoch);
  }
  detachBrick(pipe);
  close(pipe);
  drop(pipe);
  releaseSource(source);
}

console.log("Raster stacking, ambient removal, cadence recovery, and SHM metadata passed.");
