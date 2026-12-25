// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.
//
// Exercise the native brick and SHM output with a synthetic camera. No rig.

import { attachBrick, detachBrick, createSource, releaseSource, advertise, drop, close } from "./support/bricks.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Aravis, Pipe, Testing, Vision, __origin__ } from "core";

const require = createRequire(import.meta.url);
type ReadResult = { seq: bigint; originX: number; originY: number; meta: { deviceTimestamp: bigint } };
const reader = require(join(dirname(__origin__), `${basename(__origin__, ".node")}-shm-reader.node`)) as {
  open(name: string): object;
  readInto(handle: object, destination: ArrayBuffer, lastSeq: bigint): ReadResult | { closed: true } | null;
  close(handle: object): void;
};

// Exercise both the SIMD lanes and scalar tail. Alpha is deliberately brighter
// than the three optical channels, and values at or below neutral stay dark.
const rgba = new Uint8Array(19 * 4);
const raster = new Uint8Array(19);
for (let i = 0; i < raster.length; i++) rgba.set([0, 120 + i, 127, 255], i * 4);
assert.deepEqual(Vision.maxChannelRaster(rgba, 4, raster, 128), { low: 0, high: 10 });
assert.deepEqual([...raster], Array.from({ length: 19 }, (_, i) => Math.max(0, i - 8)));
assert.deepEqual(Vision.maxChannelRaster(rgba, 4, raster), { low: 127, high: 138 });

const source = "test/alternating/source";
const pipe = "test/alternating/result";
const width = 4;
const height = 3;
const stride = width * 4;
const bytesPerFrame = height * stride;
const periodNs = 10_000_000n;
const start = 5_000_000_000n;
const phaseA = [20, 90, 220, 253];
const phaseB = [230, 90, 20, 254];
const neutral = [128, 128, 128, 255];
const brightA = [255, 128, 0, 253];
const brightB = [255, 128, 0, 254];

assert.equal(createSource(source), true);
advertise({ id: pipe, width, height, stride, bytesPerFrame, channels: 4, pixelFormat: "RGBA8", dtype: "U8", ringDepth: 4 });
assert.throws(() => attachBrick("alternating", pipe, { inputs: [source], params: { periodNs: 0n } }), /periodNs/);
assert.equal(attachBrick("alternating", pipe, { inputs: [source], params: { periodNs } }), true);
const connection = Pipe.connect(pipe);
const handle = reader.open(connection.shmName);
const destination = new ArrayBuffer(bytesPerFrame);
let sequence = 0n;

async function check(cycle: number, expected: number[], stampOffset = 0n, originX = 0): Promise<void> {
  const pixels = cycle % 2 ? phaseB : phaseA;
  const buffer = Uint8Array.from({ length: bytesPerFrame }, (_, index) => pixels[index % 4]!);
  const deviceTimestamp = start + BigInt(cycle) * periodNs + stampOffset;
  assert.equal(Testing.pushFrame(source, { buffer, width, height, originX, originY: 2, deviceTimestamp }), true);
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const result = reader.readInto(handle, destination, sequence);
    if (result && !("closed" in result)) {
      sequence = result.seq;
      assert.equal(result.meta.deviceTimestamp, deviceTimestamp, `cycle ${cycle}: source timestamp`);
      assert.equal(result.originX, originX, `cycle ${cycle}: source origin X`);
      assert.equal(result.originY, 2, `cycle ${cycle}: source origin Y`);
      const output = new Uint8Array(destination);
      for (let index = 0; index < output.length; index += 4)
        assert.deepEqual([...output.subarray(index, index + 4)], expected, `cycle ${cycle}: pixel ${index / 4}`);
      return;
    }
    await delay(2);
  }
  assert.fail(`Cycle ${cycle} never reached the alternating pipe`);
}

try {
  await delay(100); // let the demand gate subscribe to the synthetic camera
  await check(0, neutral);
  await check(1, brightB);
  await check(2, brightA, 1_000_000n);
  await check(4, neutral); // one missing camera frame
  await check(5, brightB);
  await check(6, neutral, -15_000_000n); // device timestamp goes backwards
  await check(7, neutral); // the elapsed interval is still off cadence
  await check(8, brightA); // source sequence preserved the phase across the glitch
  await check(11, neutral); // two missing camera frames
  await check(12, brightA);
  await check(13, neutral, 0n, 1); // moved crop must not be paired with prior pixels
  await check(14, brightA, 0n, 1);
} finally {
  reader.close(handle);
  Pipe.disconnect(pipe, connection.epoch);
  detachBrick(pipe);
  close(pipe);
  drop(pipe);
  releaseSource(source);
}

console.log("Alternating contrast, cadence recovery, and SHM metadata passed.");
