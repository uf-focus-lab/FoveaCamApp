// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A recording connects tap-only: no ring write, the producer's one shared copy,
// every frame. A compressed one keeps every frame in order, or counts what the
// compressor shed as its own cause. Synthetic sources, no hardware.
// spec: docs/spec/orchestration/capture-recording.md#counter-invariants
// Run UNSANDBOXED: /opt/homebrew/bin/node core/test/113-record-taps.ts

import { attachBrick, detachBrick, createSource, releaseSource, advertise, drop, brickStats } from "./support/bricks.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomFillSync } from "node:crypto";
import { inflateSync } from "node:zlib";
import { McapIndexedReader } from "@mcap/core";
import { Aravis, Pipe, Recorder, Testing, cleanup, steadyNowNs } from "core";
import type { Mat } from "core/Vision";
import { recording } from "./support/recording.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const dir = mkdtempSync(join(tmpdir(), "record-taps-"));
const invariants = (c: ReturnType<typeof Recorder.stats>[string]) => {
  assert.equal(c.written + c.dropped, c.ingested, "written + dropped == ingested");
  assert.equal(c.droppedQueue + c.droppedRing + c.droppedUpstream, c.dropped, "every drop has a cause");
};
const messages = async (path: string, topic = "frames") => {
  const file = readFileSync(path);
  const reader = await McapIndexedReader.Initialize({ readable: {
    size: async () => BigInt(file.length),
    read: async (offset, length) => file.subarray(Number(offset), Number(offset + length)),
  } });
  const out: { data: Uint8Array; logTime: bigint }[] = [];
  for await (const { data, logTime } of reader.readMessages({ topics: [topic] })) out.push({ data, logTime });
  return out;
};

// ---- a tap-only recording of a brick --------------------------------------
{
  const width = 64, height = 48, channels = 4, SOURCE = "camera/test/convert", CROP = "camera/test/slice/a", NEXT = "camera/test/slice/a/slice/b";
  const image = Object.assign(Uint8Array.from({ length: width * height * channels }, (_, i) => i % 251), { shape: [height, width], channels }) as unknown as Mat;
  const attach = (id: string, source: string) => {
    advertise({ id, width, height, channels, pixelFormat: "RGBA8", dtype: "U8", stride: width * channels, bytesPerFrame: width * height * channels, ringDepth: 4 });
    attachBrick("fovea", id, { inputs: [source], params: { rect: { x: 0, y: 0, width, height } } });
  };
  createSource(SOURCE, image, 200, true);
  attach(CROP, SOURCE);
  attach(NEXT, CROP);
  Pipe.connect(CROP, 0);
  const path = join(dir, "raw.fcap");
  const recorder = recording("recorder/raw", path);
  Recorder.addStream(recorder, "frames", CROP, {}, false);
  await sleep(700);

  const { dispatch } = brickStats(CROP)!;
  assert(dispatch!.tap.count > 40, `${dispatch!.tap.count} frames`);
  assert.equal(dispatch!.ring.count, 0, "nothing reads the ring, nothing writes it");
  assert.equal(dispatch!.record.count, 0, "the recorder keeps the shared copy");
  assert.equal(dispatch!.tap.count, dispatch!.taps, "one copy per recorded frame");
  assert(brickStats(CROP)!.frameAge!.count > 0, "a tap-only pipe still reports its frame age");
  assert(Pipe.list().find(({ id }) => id === CROP)!.bytesTotal > 0, "and its byte flow");

  // A chained brick and the recorder share the frame.
  Pipe.connect(NEXT);
  await sleep(300);
  const shared0 = brickStats(CROP)!.dispatch!;
  await sleep(300);
  const shared1 = brickStats(CROP)!.dispatch!;
  assert.equal(shared1.taps - shared0.taps, 2 * (shared1.frames - shared0.frames));
  assert.equal(shared1.tap.count - shared0.tap.count, shared1.frames - shared0.frames);

  await Recorder.finalize(recorder, 1);
  const counters = Recorder.stats(recorder).frames!;
  invariants(counters);
  assert.equal(counters.written, counters.ingested);
  Recorder.destroy(recorder);
  const recorded = await messages(path);
  assert.equal(recorded.length, counters.written);
  for (const { data } of recorded) assert.deepEqual(Buffer.from(data), Buffer.from((image as unknown as Uint8Array).buffer));
  for (const id of [NEXT, CROP]) { detachBrick(id); drop(id); }
  releaseSource(SOURCE);
}

// ---- a compressed recording ------------------------------------------------
const compressed = async (size: number, fps: number, level: number, ms: number, end: "stop" | "remove" = "stop") => {
  const bytes = size * size, RAW = "camera/test/raw", ZLIB = `${RAW}/zlib`;
  let state = 1;
  const noise = Uint8Array.from({ length: bytes }, () => 100 + ((state = Math.imul(state, 1103515245) + 12345) >>> 28));
  const geometry = { width: size, height: size, channels: 1, dtype: "U8", stride: size, bytesPerFrame: bytes, ringDepth: 4 };
  advertise({ ...geometry, id: RAW, pixelFormat: "Mono8" });
  advertise({ ...geometry, id: ZLIB, pixelFormat: "Mono8/zlib", maxBytes: bytes + (bytes >> 8) + 64 });
  attachBrick("test-raw", RAW, { params: { image: Object.assign(noise, { shape: [size, size], channels: 1 }), fps } });
  attachBrick("compress", ZLIB, { inputs: [RAW], params: { level } });
  const path = join(dir, `zlib-${size}.fcap`);
  const recorder = recording("recorder/zlib", path);
  Recorder.addStream(recorder, "frames", ZLIB, {}, false);
  Recorder.addStream(recorder, "raw", RAW, {}, false);
  Pipe.connect(ZLIB, 0);
  await sleep(ms);
  const raw = brickStats(RAW)!, zlib = brickStats(ZLIB)!;
  if (end === "remove") for (const name of ["frames", "raw"]) Recorder.removeStream(recorder, name);
  await Recorder.finalize(recorder, ms / 1000);
  const { frames: counters, raw: source } = Recorder.stats(recorder) as Record<string, ReturnType<typeof Recorder.stats>[string]>;
  Recorder.destroy(recorder);
  detachBrick(ZLIB);
  drop(ZLIB);
  detachBrick(RAW);
  drop(RAW);
  invariants(counters);
  const recorded = await messages(path);
  assert.equal(recorded.length, counters.written);
  assert.equal(Buffer.compare(inflateSync(recorded.at(-1)!.data), noise), 0);
  assert(Math.abs(counters.ingested - source.ingested) <= 1, `every exposure is written or counted: ${counters.ingested} of ${source.ingested}`);
  const uncompressed = await messages(path, "raw"), times = new Set(uncompressed.map(({ logTime }) => logTime));
  if (!source.dropped) for (const { logTime } of recorded.slice(0, -1)) assert(times.has(logTime), "queueing does not move a frame in time");
  if (end === "stop") assert(recorded.at(-1)!.logTime >= uncompressed.at(-2)!.logTime, "the last frame before the stop is written");
  assert.equal(raw.dispatch!.ring.count, 0, "the raw ring has no reader");
  assert.equal(raw.busyMs, 0, "a raw brick renders nothing: its cost is dispatch");
  assert.equal(zlib.queue!.capacity, 8);
  return { counters, zlib, raw };
};
{
  const { counters } = await compressed(128, 60, 1, 1200);
  assert(counters.written > 20, `${counters.written} frames`);
  assert.equal(counters.written, counters.ingested, "a compressor that keeps up loses nothing");
}
{
  const { counters, zlib, raw } = await compressed(1024, 120, 9, 2000);
  assert(counters.droppedUpstream > 0, `level 9 cannot keep up: ${JSON.stringify(counters)}`);
  assert.equal(zlib.queue!.highWater, 8, "the queue filled before a frame was shed");
  assert(zlib.busyMs > 10 * zlib.dispatch!.totalMs, "compression is busy time, the offer is not");
  assert(raw.inputs.frame!.count > 2 * counters.written, "the camera thread never waited for it");
}
{
  const { counters } = await compressed(1024, 60, 9, 1000, "remove");
  assert(counters.droppedUpstream >= 8, "a stream removed at once counts what was queued");
}
// ---- stopping three compressed streams keeps what each had queued ----------
{
  const SIZE = 1024, CAMERAS = ["a", "b", "c"], path = join(dir, "three.fcap");
  const noise = Object.assign(randomFillSync(new Uint16Array(SIZE * SIZE)), { shape: [SIZE, SIZE], channels: 1 }) as unknown as Mat;
  const pipe = (name: string) => `camera/three-${name}/raw`;
  for (const name of CAMERAS) {
    advertise({ id: pipe(name), width: SIZE, height: SIZE, channels: 1, pixelFormat: "Mono12", dtype: "U16", stride: 2 * SIZE, bytesPerFrame: 2 * SIZE * SIZE, ringDepth: 4 });
    attachBrick("test-raw", pipe(name), { params: { image: noise, fps: 120 } });
    advertise({ id: `${pipe(name)}/zlib`, width: SIZE, height: SIZE, channels: 1, pixelFormat: "Mono12/zlib", dtype: "U16", stride: 0, bytesPerFrame: 3 * SIZE * SIZE, ringDepth: 4 });
    attachBrick("compress", `${pipe(name)}/zlib`, { inputs: [pipe(name)], params: { level: 9 } });
    Pipe.connect(`${pipe(name)}/zlib`, 0);
  }
  const recorder = recording("recorder/three", path);
  for (const name of CAMERAS) Recorder.addStream(recorder, name, `${pipe(name)}/zlib`, {}, false);
  await sleep(1200);
  const stopped = BigInt(steadyNowNs());
  await Recorder.finalize(recorder, 1);
  const drops = Recorder.stats(recorder);
  for (const name of CAMERAS) {
    invariants(drops[name]!);
    const times = (await messages(path, name)).map(({ logTime }) => logTime);
    const tail = times.slice(-8), span = Number(tail.at(-1)! - tail[0]!) / 1e6;
    assert(Number(stopped - tail.at(-1)!) / 1e6 < 25, `${name}: the newest frame before the stop is written`);
    assert(span < 7 * (1000 / 120) + 25, `${name}: the queued frames are consecutive (${span.toFixed(1)} ms)`);
  }
  Recorder.destroy(recorder);
  for (const name of CAMERAS) {
    detachBrick(`${pipe(name)}/zlib`);
    detachBrick(pipe(name));
  }
}
rmSync(dir, { recursive: true, force: true });
cleanup();
console.log("OK: tap-only recording shares one copy; compression keeps every frame or names its drops");
