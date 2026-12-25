// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What a producer is charged for its subscribers: one deep copy per in-process
// tap, one ring write per connected pipe, the frame's age at that write; and
// every producer thread carries its node id. No hardware (synthetic sources).
// Run UNSANDBOXED: /opt/homebrew/bin/node core/test/111-dispatch-meters.ts

import assert from "node:assert/strict";
import { Aravis, Pipe, Testing, cleanup } from "core";
import type { ProbeSnapshot } from "core/Pipe";
import type { Mat } from "core/Vision";
import { brickStats } from "./support/bricks.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const width = 64, height = 48, channels = 4;
const frameBytes = width * height * channels;
const image = Object.assign(new Uint8Array(frameBytes), { shape: [height, width], channels }) as unknown as Mat;

const advertise = (id: string) => Pipe.advertise({
  id, width, height, channels, pixelFormat: "RGBA8", dtype: "U8",
  stride: width * channels, bytesPerFrame: frameBytes, ringDepth: 4,
});
const slice = (id: string, source: string) => {
  advertise(id);
  Aravis.attachBrick("fovea", id, { inputs: [source], params: { rect: { x: 0, y: 0, width, height } } });
  Pipe.connect(id);
};
const retire = (id: string) => {
  Aravis.detachBrick(id);
  Pipe.drop(id);
};
const between = (before: ProbeSnapshot, after: ProbeSnapshot) => ({
  frames: after.dispatch!.frames - before.dispatch!.frames,
  tap: after.dispatch!.tap.count - before.dispatch!.tap.count,
  tapBytes: after.dispatch!.tap.bytes - before.dispatch!.tap.bytes,
  ring: after.dispatch!.ring.count - before.dispatch!.ring.count,
  ringBytes: after.dispatch!.ring.bytes - before.dispatch!.ring.bytes,
});

const SOURCE = "camera/test/convert", CROP = "camera/test/slice/a", CHAINED = "camera/test/slice/a/slice/b";
const OTHER = "camera/test/slice/c", TICKS = "camera/ticks/convert", TICKED = "camera/ticks/slice/a";

Testing.createSource(SOURCE, image, 200, true);
slice(CROP, SOURCE);
slice(OTHER, SOURCE);
slice(CHAINED, CROP);
await sleep(300);

const source0 = Testing.sourceStats(SOURCE)!, crop0 = brickStats(CROP)!;
await sleep(500);
const source = between(source0, Testing.sourceStats(SOURCE)!), crop = between(crop0, brickStats(CROP)!);

assert(source.frames > 20, `the source dispatched ${source.frames} frames`);
assert.equal(source.tap, 2 * source.frames, "one deep copy per tap per frame");
assert.equal(source.tapBytes, source.tap * frameBytes);
assert.equal(source.ring, 0, "the source has no pipe");
assert.equal(crop.tap, crop.frames, "the crop feeds one downstream brick");
assert.equal(crop.ring, crop.frames, "the crop's connected pipe is written once per frame");
assert.equal(crop.ringBytes, crop.ring * frameBytes);

const stats = brickStats(CROP)!;
assert(stats.dispatch!.totalMs >= stats.dispatch!.tap.ms + stats.dispatch!.ring.ms, "the total holds both copies");
assert(stats.frameAge!.meanMs >= 0 && stats.frameAge!.meanMs < 1000, `mean age ${stats.frameAge!.meanMs} ms`);
assert(stats.frameAge!.maxMs >= stats.frameAge!.lastMs);
assert.equal(Testing.sourceStats(SOURCE)!.frameAge, undefined, "no ring write, no age");

const names = Testing.threadNames();
const tail = (id: string) => (process.platform === "linux" ? id.slice(-15) : id);
for (const id of [SOURCE, CROP, OTHER, CHAINED])
  assert.equal(names.filter((name) => name === tail(id)).length, 1, `one thread named ${id}`);

Testing.createSource(TICKS, image, 100);
slice(TICKED, TICKS);
await sleep(200);
assert(brickStats(TICKED)!.dispatch!.ring.count > 0);
assert.equal(brickStats(TICKED)!.frameAge, undefined, "a tick count is not a host time");

for (const id of [TICKED, CHAINED, OTHER, CROP]) retire(id);
for (const id of [SOURCE, TICKS]) Testing.releaseSource(id);
await sleep(50);
assert(!Testing.threadNames().some((name) => name.startsWith("camera/")), "no producer thread outlives its brick");
cleanup();
console.log("OK: dispatch copies, ring writes, frame age and thread names");
