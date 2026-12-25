// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What a producer is charged for its subscribers: one deep copy per frame
// however many taps share it, one ring write per connected pipe, the frame's age there; and
// every producer thread carries its node id. No hardware (synthetic sources).
// Run UNSANDBOXED: /opt/homebrew/bin/node core/test/111-dispatch-meters.ts

import assert from "node:assert/strict";
import { Aravis, Pipe, Testing, cleanup, steadyNowNs } from "core";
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
  taps: after.dispatch!.taps - before.dispatch!.taps,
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
assert.equal(source.taps, 2 * source.frames, "both bricks were handed every frame");
assert.equal(source.tap, source.frames, "they share one deep copy per frame");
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
for (const id of [SOURCE, CROP, OTHER, CHAINED])
  assert.equal(names.filter((name) => name === Testing.shortThreadName(id, process.platform === "linux" ? 15 : 63)).length, 1, `one thread named ${id}`);

const [left, right] = ["24155467", "24155481"].map((serial) =>
  Testing.shortThreadName(`camera/${serial}/convert/scale/scope-needle`, 15));
assert.equal(left, "5467:ope-needle");
assert.notEqual(left, right, "two eyes differ within 15 characters");
assert.equal(Testing.shortThreadName("recorder/manual-control", 15), "/manual-control");

const AHEAD = "camera/ahead/convert", AHEAD_CROP = "camera/ahead/slice/a";
Testing.createSource(AHEAD);
slice(AHEAD_CROP, AHEAD);
while (!brickStats(AHEAD_CROP)!.frameAge) {
  Testing.pushFrame(AHEAD, { deviceTimestamp: steadyNowNs() + 50_000_000n, width, height });
  await sleep(20);
}
assert(brickStats(AHEAD_CROP)!.frameAge!.lastMs < 0, "a stamp ahead of the host clock reads as a negative age");
retire(AHEAD_CROP);
Testing.releaseSource(AHEAD);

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
