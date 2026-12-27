// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// KCF finds a faint, noisy object from the first frame after its seed, whatever its
// texture. spec: docs/spec/orchestration/core-trackers.md#kcf-gray
import assert from "node:assert/strict";
import { Testing } from "core";
import type { TrackResult } from "core/Tracker";
import { createSource, drop, stop, track } from "./support/bricks.ts";
import { waitUntil } from "./support/sim.ts";

const width = 320, height = 240, SEEDS = 16, SIZES = [48, 64, 96], CONTRAST = 10, NOISE = 6;

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Blocks of grey close to each other on an even ground, with fresh sensor noise in each picture. */
function pictures(size: number, seed: number): () => Uint8Array {
  const next = random(seed), blocks = Float32Array.from({ length: 256 }, () => 128 + CONTRAST * (next() - 0.5) * 2);
  const x0 = (width - size) / 2, y0 = (height - size) / 2, block = size / 8;
  return () => {
    const out = new Uint8Array(width * height * 4);
    for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) {
      const u = Math.floor((x - x0) / block), v = Math.floor((y - y0) / block);
      const grey = u >= 0 && u < 8 && v >= 0 && v < 8 ? blocks[v * 8 + u]! : 110;
      out.fill(Math.max(0, Math.min(255, grey + NOISE * (next() - 0.5) * 2)), i, i + 3);
      out[i + 3] = 255;
    }
    return out;
  };
}

const source = "test/kcf-seeds";
createSource(source);
const tracker = track(source);
const results = (tracker as AsyncIterable<TrackResult>)[Symbol.asyncIterator]();
let stamp = 0n;
const push = (buffer: Uint8Array) => assert(Testing.pushFrame(source, { deviceTimestamp: ++stamp, width, height, buffer }));

const lost: string[] = [];
for (const size of SIZES) for (let seed = 1; seed <= SEEDS; seed++) {
  const picture = pictures(size, 1000 * size + seed);
  const roi = { x: (width - size) / 2, y: (height - size) / 2, width: size, height: size };
  const taken = tracker.probe().inputs.frame!.count;
  tracker.arm(roi);
  push(picture());
  await waitUntil(() => tracker.probe().inputs.frame!.count > taken, 5000, "the seed frame");
  for (let n = 1; n <= 3; n++) {
    push(picture());
    const { found, bbox, deviceTimestamp } = (await results.next()).value!;
    assert.equal(deviceTimestamp, stamp);
    if (found && Math.hypot(bbox!.x - roi.x, bbox!.y - roi.y) <= 2) continue;
    lost.push(`${size} px, seed ${seed}, frame ${n}: ${found ? `at ${bbox!.x},${bbox!.y}` : "not found"}`);
    break;
  }
}
stop(tracker.probe().name);
drop(source);
assert.deepEqual(lost, [], `lost ${lost.length} of ${SEEDS * SIZES.length}`);
console.log(`128-kcf-seeds: ${SEEDS * SIZES.length} seeds found from the first frame.`);
process.exit(0);
