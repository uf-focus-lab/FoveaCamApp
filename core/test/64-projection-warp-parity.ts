// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

// Calibrate-distortion uses the latest homography for each frame. Verify
// byte parity with its former worker, including fractional border samples
// and pixels left blank after a second fit reuses the brick's output buffer.
import { attachBrick, detachBrick, createSource, releaseSource, advertise, drop, close } from "./support/bricks.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { Aravis, Pipe, Testing, Vision, __origin__ } from "core";

const prefix = basename(__origin__, ".node");
const reader = createRequire(import.meta.url)(join(dirname(__origin__), `${prefix}-shm-reader.node`)) as {
  open(name: string): object;
  readInto(handle: object, dest: ArrayBuffer, lastSeq: bigint):
    | { seq: bigint; meta: { deviceTimestamp: bigint } }
    | { closed: true }
    | null;
  close(handle: object): void;
};
const source = "test/projection/source";
const id = "test/projection/undistort";
const width = 16;
const height = 12;
const channels = 4;
const image = Object.assign(
  Uint8Array.from({ length: width * height * channels }, (_, i) => (i % 251) + 1),
  { shape: [height, width] as [number, number], channels },
);
const translate = (x: number, y: number) => Object.assign(
  new Float64Array([1, 0, x, 0, 1, y, 0, 0, 1]),
  { shape: [3, 3] as [number, number], channels: 1 },
);
assert.equal(createSource(source), true);
try {
  const epoch = advertise({
    id, width, height, channels, pixelFormat: "RGBA8", dtype: "U8",
    stride: width * channels, bytesPerFrame: image.byteLength, ringDepth: 4,
  });
  assert.equal(attachBrick("undistort", id, {
    inputs: [source], params: { homography: true, ringCapacity: 2, transparentBorder: true },
  }), true);
  const handle = reader.open(Pipe.connect(id).shmName);
  try {
    const buffer = new ArrayBuffer(image.byteLength);
    let lastSeq = 0n;
    const fits = [translate(0, 0), translate(2.5, -1.25), translate(-3.25, 2.5)];
    for (const [index, H] of fits.entries()) {
      const deviceTimestamp = BigInt(index + 1);
      assert.equal(Aravis.pushHomography(id, 0n, H), true);
      const expected = Uint8Array.from(Vision.wrapPerspective(image, H));
      const deadline = Date.now() + 2000;
      for (;;) {
        assert(Date.now() < deadline, `no projected frame for fit ${index}`);
        assert.equal(Testing.pushFrame(source, { deviceTimestamp, width, height, buffer: image }), true);
        await new Promise((resolve) => setTimeout(resolve, 10));
        const result = reader.readInto(handle, buffer, lastSeq);
        if (!result || "closed" in result) continue;
        lastSeq = result.seq;
        if (result.meta.deviceTimestamp !== deviceTimestamp) continue;
        assert.deepEqual(new Uint8Array(buffer), expected, `worker warp parity for fit ${index}`);
        break;
      }
    }
  } finally {
    reader.close(handle);
    Pipe.disconnect(id, epoch);
  }
} finally {
  detachBrick(id);
  drop(id);
  releaseSource(source);
}
