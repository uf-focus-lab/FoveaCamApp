// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The target detector's JS surface: one drawn frame, and the node on the fake
// camera, which never shows the target. Accuracy is test/target-detector.cpp's.

import assert from "node:assert/strict";
import { Testing, Aravis, Vision } from "core";
import { detectTargets, setBrickParams, stop } from "./support/bricks.ts";
import { DEFAULT_DISPLAY, frameBit, layoutTarget, type TargetLayout } from "../../app/lib/target-pattern.ts";

const [W, H] = [512, 512];
/** Display pixels per frame pixel. */
const STEP = 4;
const layout = layoutTarget({ ...DEFAULT_DISPLAY, scale: "display", distanceMm: 3000, revision: 2 });

/** The panel's top left as an unblurred camera sees it: each pixel its area's mean light. */
function shown(target: TargetLayout) {
  const width = W * STEP, height = H * STEP, light = new Uint8Array(width * height);
  const put = (u: number, v: number) => { if (u >= 0 && v >= 0 && u < width && v < height) light[v * width + u] = 1; };
  const r = target.dot / 2, m = target.module;
  for (const { u, v } of target.dots)
    for (let y = -Math.ceil(r); y < r; y++)
      for (let x = -Math.ceil(r); x < r; x++) if (Math.hypot(x + 0.5, y + 0.5) <= r) put(u + x, v + y);
  for (const { id, u, v } of target.markers)
    for (let y = 0; y < 8 * m; y++)
      for (let x = 0; x < 8 * m; x++) if (frameBit(id, Math.floor(y / m), Math.floor(x / m))) put(u - 4 * m + x, v - 4 * m + y);
  const image = new Uint8Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let sum = 0;
      for (let v = 0; v < STEP; v++) for (let u = 0; u < STEP; u++) sum += light[(y * STEP + v) * width + x * STEP + u]!;
      image[y * W + x] = 10 + (170 * sum) / STEP ** 2;
    }
  return Object.assign(image, { shape: [H, W], channels: 1 });
}

const next = layoutTarget({ ...layout, revision: 3 });
const frame = shown(layout);
const seen = await Vision.detectTarget(frame, { layout, pixelFormat: "Mono8" });
assert.deepEqual([seen.fault, seen.width, seen.height, seen.revision], [null, W, H, 2]);
assert(seen.dots.ids.length > 400, `${seen.dots.ids.length} dots`);
assert.equal(seen.counts.found, seen.dots.ids.length);
assert.equal(seen.counts.found + seen.counts.missing + seen.counts.saturated + seen.counts.misshapen, seen.counts.predicted);
const places = new Map(layout.dots.map(d => [d.id, d]));
let sum = 0;
seen.dots.ids.forEach((id, i) => {
  const { u, v } = places.get(id)!;
  sum += (seen.dots.xy[2 * i]! - (u / STEP - 0.5)) ** 2 + (seen.dots.xy[2 * i + 1]! - (v / STEP - 0.5)) ** 2;
});
const rms = Math.sqrt(sum / (2 * seen.dots.ids.length));
assert(rms < 0.05, `centers ${rms} px rms from where they were drawn`);
assert(Math.abs(seen.middle!.u - (W / 2) * STEP) < 1 && Math.abs(seen.middle!.v - (H / 2) * STEP) < 1, "middle");
assert(seen.dots.shift.every(s => Math.abs(s) < 0.001) && seen.dots.sigma.every(s => s >= 0 && s < 0.05));
assert(seen.dots.peak.every(p => p > 0.4 && p < 0.8));
assert(seen.markers.length > 4 && seen.markers.every(m => m.corners.length === 4));

const stale = await Vision.detectTarget(frame, { layout: next, pixelFormat: "Mono8" });
assert.deepEqual([stale.fault, stale.dots.ids.length], ["wrong_revision", 0]);
await assert.rejects(Vision.detectTarget(frame, { layout, pixelFormat: "Mono8", full: 100 }).then(d => { if (d.fault) throw new Error(d.fault); }), /overexposed/);
assert.throws(() => Vision.detectTarget(frame, { layout, pixelFormat: "RGB8" }), /raw Bayer or Mono/);

Testing.enableFakeCamera();
const camera = (await Aravis.Camera.list())[0]!;
const name = `camera/${camera.serial}/target`;
assert.throws(() => detectTargets(camera, name, { layout: {} }), /Target layout without dot/);
const detector = detectTargets(camera, name, { layout });
const results = detector[Symbol.asyncIterator]();
let last = 0, stamp = 0n;
for (let i = 0; i < 8; i++) {
  const { value } = await results.next();
  assert.deepEqual([value.fault, value.revision, value.middle, value.dots.ids.length], ["no_target", null, null, 0]);
  assert(value.seq > last && value.deviceTimestamp > stamp && value.exposureMidpoint <= value.deviceTimestamp);
  [last, stamp] = [value.seq, value.deviceTimestamp];
  if (i === 3) setBrickParams(name, { layout: next });
}
const probe = detector.probe();
assert.equal(probe.name, name);
assert(probe.inputs.frame!.count >= 8 && probe.outputs.target!.count >= 8 && probe.outputs.target!.maxIntervalMs > 0);
assert(probe.detectMs > 0 && probe.utilization >= 0);

await results.return!();
stop(name);
camera.release();
console.log(`111-target-detector: ${seen.dots.ids.length} dots, ${rms.toFixed(4)} px rms, ${seen.detectMs.toFixed(1)} ms OK.`);
