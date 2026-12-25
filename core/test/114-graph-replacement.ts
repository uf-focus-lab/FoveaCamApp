// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A picture brick is replaced under its readers: a recording and a tracker go on
// with the new brick, a ring reader of the old one is told, and a change that a
// reader cannot follow is refused whole. Synthetic source, no hardware.
// spec: docs/spec/orchestration/stream-graph.md#replacement

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __origin__, Graph, Pipe, Recorder, Tracker, cleanup } from "core";
import type { Description } from "core/Graph";
import type { Mat } from "core/Vision";
import { createSource, releaseSource } from "./support/bricks.ts";
import { recording } from "./support/recording.ts";
import { sleep, waitUntil } from "./support/sim.ts";

const [W, H] = [256, 192], SOURCE = "camera/test/convert", FLAT = "camera/test/undistort", KCF = `${FLAT}/kcf`;
const reader = createRequire(import.meta.url)(__origin__.replace(/\.node$/, "-shm-reader.node"));
const image = Object.assign(Uint8Array.from({ length: W * H * 4 }, (_, i) => ((i >> 2) % W ^ (i >> 5)) & 255), { shape: [H, W], channels: 4 }) as unknown as Mat;
const mat = (values: number[], shape: number[]) => Object.assign(Float64Array.from(values), { shape, channels: 1 }) as unknown as Mat<Float64Array>;
const cal = (f: number) => ({
  sensor_size: { width: W, height: H },
  camera_matrix: mat([f, 0, W / 2, 0, f, H / 2, 0, 0, 1], [3, 3]), dist_coeffs: mat([0, 0, 0, 0, 0], [1, 5]), rvecs: [], tvecs: [],
});
const output = { width: W, height: H, channels: 4, stride: W * 4, bytesPerFrame: W * H * 4, pixelFormat: "RGBA8", dtype: "U8" };
const graph = (f: number, more: object = {}, kind = "kcf") => ({
  nodes: {
    [FLAT]: { kind: "undistort", inputs: [SOURCE], params: { cal: cal(f) }, output: { ...output, ...more }, expose: { ringDepth: 4 } },
    [KCF]: { kind, inputs: [FLAT] },
  },
  holds: [{ pipe: FLAT, maxHz: 60, by: "worker" }],
}) as unknown as Description;

createSource(SOURCE, image, 100, true);
const first = Graph.apply("app", graph(300))[FLAT]!;
const ring = reader.open(first.shmName);

const dir = mkdtempSync(join(tmpdir(), "replacement-"));
const recorder = recording("recorder/r", join(dir, "r.fcap"));
Recorder.addStream(recorder, "flat", FLAT, {}, false);
const tracker = Tracker.tracker(KCF);
let results = 0, ended = false;
void (async () => {
  for await (const _ of tracker) results++;
  ended = true;
})();
tracker.arm({ x: 60, y: 60, width: 64, height: 64 });
const flowing = async (what: string) => {
  const [tracked, written] = [results, Recorder.stats(recorder).flat!.written];
  await waitUntil(() => results > tracked + 5 && Recorder.stats(recorder).flat!.written > written + 5, 3000, what);
};
await flowing("tracking and recording");

// ---- a new calibration: another epoch, the same readers ----
for (let i = 0; i < 5; i++) {
  const next = Graph.apply("app", graph(310 + i))[FLAT]!;
  assert.equal(next.epoch, first.epoch + 1 + i);
  await flowing(`replacement ${i}`);
}
assert(!ended, "the tracker is the same one");
const row = (id: string) => Graph.report().find((r) => r.id === id)!;
assert.equal(row(FLAT).pipe!.consumers, 1, "the hold moved along");
assert.equal(row(KCF).state, "running");

// ---- the ring of the old brick says so and the new one delivers ----
const frame = new Uint8Array(W * H * 4);
let read = reader.readInto(ring, frame, 0n);
while (read && !read.closed) read = reader.readInto(ring, frame, read.seq);
assert(read?.closed, "a reader of the old ring is told, never given another node's frames");
reader.close(ring);
const next = reader.open(Graph.apply("app", graph(314))[FLAT]!.shmName);
await waitUntil(() => reader.latestSeq(next) > 0n, 2000, "the new ring");
reader.close(next);

// ---- what a reader cannot follow is refused, and nothing changes ----
const before = JSON.stringify(Graph.report().map(({ id, epoch, state }) => [id, epoch, state]));
assert.throws(() => Graph.apply("app", graph(314, { bytesPerFrame: W * H * 4, maxBytes: W * H * 8 })), /is being recorded and cannot change its format/);
assert.throws(() => Graph.apply("app", graph(314, {}, "hybrid")), /is being read and cannot be replaced/);
assert.throws(() => Graph.apply("app", { nodes: { ...graph(314).nodes, depth: { kind: "stereo", inputs: [FLAT, FLAT], output: { ...output, pixelFormat: "Disparity32F", dtype: "F32", channels: 1 } }, sorted: { kind: "alternating", inputs: ["depth"], params: { periodNs: 1_000_000n }, output } } } as unknown as Description), /reads RGBA8 as `frame`, not the Disparity32F/);
assert.equal(JSON.stringify(Graph.report().map(({ id, epoch, state }) => [id, epoch, state])), before);
await flowing("after the refusals");

await Recorder.finalize(recorder, 1);
const counters = Recorder.stats(recorder).flat!;
assert.equal(counters.written + counters.dropped, counters.ingested);
Recorder.destroy(recorder);
Graph.apply("app", {});
await waitUntil(() => ended, 1000, "the iteration to end with its node");
assert.throws(() => Tracker.tracker(KCF), /no such node/);

// ---- malformed declarations are named ----
const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;
assert.throws(() => Graph.apply("app", { nodes: { x: { kind: "undistort", inputs: [SOURCE], params: { cal: cyclic }, output } } } as unknown as Description), /without cycles/);
assert.throws(() => Graph.apply("app", graph(300, { widht: 3 })), /has no field `widht`/);
const hollow = { ...cal(300), camera_matrix: Object.assign(new Float64Array(0), { shape: [3, 3], channels: 0 }) };
assert.throws(() => Graph.apply("app", { nodes: { x: { kind: "undistort", inputs: [SOURCE], params: { cal: hollow }, output } } } as unknown as Description), /at least 1 channel/);

// ---- steering patches one node without planning ----
{
  const CROP = "camera/test/fovea/a", rect = (x: number) => ({ x, y: 0, width: 64, height: 64 });
  const crop = { kind: "fovea", inputs: [SOURCE], params: { rect: rect(0) }, output: { ...output, width: 64, height: 64, stride: 256, bytesPerFrame: 64 * 64 * 4 } };
  Graph.apply("steer", { nodes: { [CROP]: crop } } as unknown as Description);
  const each = (step: (i: number) => void) => { const t = performance.now(); for (let i = 0; i < 2000; i++) step(i); return (performance.now() - t) / 2; };
  const whole = each((i) => { Graph.apply("steer", { nodes: { [CROP]: { ...crop, params: { rect: rect(i % 100) } } } } as unknown as Description); Pipe.list(); });
  const patched = each((i) => assert(Graph.patch("steer", CROP, { rect: rect(i % 100) })));
  console.log(`114: a steer costs ${patched.toFixed(1)} us of loop time as a patch, ${whole.toFixed(1)} us as an apply`);
  assert(patched < whole);
  assert.throws(() => Graph.patch("steer", CROP, { rekt: 1 }), /has no param `rekt`/);
  Graph.apply("steer", {});
}
releaseSource(SOURCE);
assert.equal(Graph.report().length, 0);
rmSync(dir, { recursive: true, force: true });
cleanup();
console.log("114-graph-replacement: readers follow a replaced node or keep it.");
