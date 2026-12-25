// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A producer renders only what its most demanding consumer can use: a display
// rate travels through a chain to the source, a consumer that wants every frame
// lifts it at once, and frames shed this way are not drops. No hardware.
// spec: docs/spec/orchestration/core-streams.md#demand
// Run UNSANDBOXED: /opt/homebrew/bin/node core/test/112-demand.ts

import { attachBrick, detachBrick, createSource, releaseSource, advertise, drop, brickStats } from "./support/bricks.ts";
import assert from "node:assert/strict";
import { Aravis, Pipe, Testing, Tracker, cleanup } from "core";
import type { Mat } from "core/Vision";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const width = 64, height = 48, channels = 4;
const image = Object.assign(new Uint8Array(width * height * channels).fill(90), { shape: [height, width], channels }) as unknown as Mat;

const attach = (id: string, source: string) => {
  advertise({
    id, width, height, channels, pixelFormat: "RGBA8", dtype: "U8",
    stride: width * channels, bytesPerFrame: width * height * channels, ringDepth: 4,
  });
  attachBrick("fovea", id, { inputs: [source], params: { rect: { x: 0, y: 0, width, height } } });
};
const retire = (id: string) => {
  detachBrick(id);
  drop(id);
};
const dispatched = (id: string) => (brickStats(id) ?? brickStats(id))?.dispatch?.frames ?? 0;
const ringWrites = (id: string) => brickStats(id)?.dispatch?.ring.count ?? 0;
const frames = async (ids: string[], ms: number) => {
  const before = ids.map(dispatched), rings = ids.map(ringWrites);
  await sleep(ms);
  return Object.fromEntries(ids.map((id, i) => [id, { frames: dispatched(id) - before[i]!, ring: ringWrites(id) - rings[i]! }]));
};

// ---- one rule over a frame clock, frame by frame ---------------------------
{
  const eyes = ["L", "R"].map((eye) => ({ source: `camera/${eye}/convert`, crop: `camera/${eye}/slice/a`, second: `camera/${eye}/slice/b` }));
  for (const { source, crop, second } of eyes) {
    createSource(source);
    attach(crop, source);
    attach(second, crop);
    Pipe.connect(second, 60);
  }
  const send = async (stamps: number[]) => {
    const before = eyes.map(({ crop, second }) => [dispatched(crop), dispatched(second)] as const);
    for (const stamp of stamps) {
      const seen = eyes.map(({ crop }) => brickStats(crop)?.inputs.frame.count ?? 0);
      eyes.forEach(({ source }, eye) =>
        Testing.pushFrame(source, { deviceTimestamp: BigInt(stamp + eye * 200), width, height }));
      while (eyes.some(({ crop }, eye) => (brickStats(crop)?.inputs.frame.count ?? 0) === seen[eye])) await sleep(0);
      await sleep(2);
    }
    return eyes.map(({ crop, second }, eye) => [dispatched(crop) - before[eye]![0], dispatched(second) - before[eye]![1]] as const);
  };
  await sleep(50);
  const steady = (periodNs: number, count: number, from: number) => Array.from({ length: count }, (_, i) => Math.round(from + i * periodNs));
  const fast = await send(steady(1e7, 120, 1e12 + 3e6));
  for (const [crop, second] of fast) {
    assert(crop >= 71 && crop <= 75, `100 Hz for 1.2 s at 60 Hz: ${crop} frames`);
    assert.equal(second, crop, "a second shed at the same rate removes nothing");
  }
  assert.deepEqual(fast[0], fast[1], "both eyes keep the same exposures");
  for (const [crop] of await send(steady(1e9 / 60, 60, 2e12)))
    assert.equal(crop, 60, "a source at the wanted rate loses no frame");
  const jittery = steady(2e7, 60, 3e12).map((at, i) => at + (i % 2 ? 0 : 1.2e7));
  for (const [crop] of await send(jittery)) assert.equal(crop, 60, "nor does a 50 Hz source whose frames come 8 ms and 32 ms apart");
  const triggered = steady(1e9 / 30, 30, 4e12).flatMap((at) => [at, at + 8e6]);
  for (const [crop] of await send(triggered)) assert.equal(crop, 60, "nor do two targets triggered 8 ms apart");
  for (const { crop } of eyes) assert.equal(brickStats(crop)!.drops.total, 0, "a shed frame is not a drop");
  for (const { source, crop, second } of eyes) {
    retire(second);
    retire(crop);
    releaseSource(source);
  }
}

// ---- demand changes on a running chain -------------------------------------
{
  const SOURCE = "camera/test/convert", CROP = "camera/test/slice/a", VIEW = "camera/test/slice/a/slice/b", FULL = "camera/test/slice/c";
  createSource(SOURCE, image, 200, true);
  attach(CROP, SOURCE);
  attach(VIEW, CROP);
  attach(FULL, SOURCE);
  Pipe.connect(VIEW, 40);
  await sleep(200);
  const shown = await frames([SOURCE, CROP, VIEW], 1000);
  for (const [id, { frames: count }] of Object.entries(shown))
    assert(count > 15 && count <= 43, `${id} ran at ${count} Hz for a 40 Hz view`);

  Pipe.connect(FULL);
  const lifted = await frames([SOURCE, FULL, VIEW], 1000);
  assert(lifted[SOURCE]!.frames > 2 * shown[SOURCE]!.frames, `every frame again: ${lifted[SOURCE]!.frames}`);
  assert(lifted[VIEW]!.ring <= 43, `the view's ring still at its own rate: ${lifted[VIEW]!.ring}`);

  assert.throws(() => Pipe.disconnect(FULL, undefined, 40), /no consumer at 40 Hz/);
  assert.equal(Pipe.consumers(FULL), 1, "a rate no consumer holds releases nothing");
  Pipe.disconnect(FULL);
  await sleep(100);
  assert((await frames([SOURCE], 1000))[SOURCE]!.frames <= 43, "the demand falls back with its consumer");

  // A tracker is a control consumer: it takes every frame of a displayed chain.
  const tracker = Tracker.createChainedHybridTracker(CROP, `${CROP}/kcf`);
  const results = tracker[Symbol.asyncIterator]();
  void (async () => { while (!(await results.next()).done); })().catch(() => {});
  await sleep(100);
  assert((await frames([CROP], 1000))[CROP]!.frames > 2 * shown[CROP]!.frames, "a tracker lifts its whole chain");
  tracker.release();

  // Held without a ring reader, a chain renders nothing.
  Pipe.disconnect(VIEW, undefined, 40);
  Pipe.connect(VIEW, 0);
  await sleep(100);
  const held = await frames([VIEW], 300);
  assert.deepEqual(held[VIEW], { frames: 0, ring: 0 });
  assert.throws(() => Pipe.connect(VIEW, -1), /maxHz/);
  assert.throws(() => Pipe.connect(VIEW, NaN), /maxHz/);
  for (const id of [VIEW, FULL, CROP]) retire(id);
  releaseSource(SOURCE);
}
cleanup();
console.log("OK: display rates shed at the source, control consumers get every frame");
