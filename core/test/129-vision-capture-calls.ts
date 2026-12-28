// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The Vision calls a capture makes, in its order, on uniform 12-bit frames: the
// average of a stack, 16 bits, BGRA, a warp, 8 bits and the difference of two eyes.
import assert from "node:assert/strict";
import { cleanup } from "core";
import { convertType, cvtColor, diff, wrapPerspective } from "core/Vision";

const W = 16, H = 12, N = 5, RAW = 2048, MOST = 4095;
const mat = <T extends object>(data: T, shape: number[], channels: number) => Object.assign(data, { shape, channels }) as any;
const near = (a: number, b: number, by: number, what: string) => assert(Math.abs(a - b) <= by, `${what}: ${a}, not ${b}`);
/** The one pixel an image repeats. */
const uniform = (image: ArrayLike<number>, what: string) => {
  assert.equal(image.length, W * H * 4, what);
  const pixel = Array.from(image).slice(0, 4);
  for (let i = 0; i < image.length; i++) assert.equal(image[i], pixel[i % 4], `${what} at ${i}`);
  return pixel;
};

const sum = new Float32Array(W * H);
for (let n = 0; n < N; n++) {
  // Frames either side of RAW, whose mean is RAW.
  const frame = mat(new Uint16Array(W * H).fill(RAW + 100 * (n - 2)), [H, W], 1);
  const scaled = convertType(frame, "32F", 1 / MOST, 0) as unknown as Float32Array;
  for (let i = 0; i < sum.length; i++) sum[i]! += scaled[i]!;
}
const mean = mat(sum.map((v) => v / N), [H, W], 1);
for (const v of mean) near(v, RAW / MOST, 1e-6, "mean");

const bgra = cvtColor(cvtColor(convertType(mean, "16U") as any, "GRAY2BGR") as any, "BGR2BGRA") as any;
const still = mat(new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), [3, 3], 1);
const warped = wrapPerspective(bgra, still) as any;
const [b, g, r, a] = uniform(warped, "16 bits");
near(b!, (RAW / MOST) * 65535, 1, "16 bits");
assert.deepEqual([g, r, a], [b, b, 65535]);

const [b8, g8, r8, a8] = uniform(convertType(warped, "8U") as any, "8 bits");
near(b8!, (RAW / MOST) * 255, 1, "8 bits");
assert.deepEqual([g8, r8, a8], [b8, b8, 255]);

// Two eyes that see the same differ in no colour.
const [left, none, right, opaque] = uniform(diff(warped, warped, true) as any, "difference");
assert.deepEqual([left, none, opaque], [right, 0, 65535]);

cleanup();
console.log("129-vision-capture-calls: mean, depth, warp and difference OK");
