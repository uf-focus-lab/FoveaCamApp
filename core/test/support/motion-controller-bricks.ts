// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A synthetic camera feeding a native frame brick, and the brick's SHM output
// read back frame by frame, for motion tests that link exposures to bricks.
import { attachBrick, detachBrick, createSource, releaseSource, advertise, drop, close } from "./bricks.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Aravis, Pipe, Testing, __origin__ } from "core";

const require = createRequire(import.meta.url);
type ReadResult = { seq: bigint; meta: { deviceTimestamp: bigint } };
const reader = require(join(dirname(__origin__), `${basename(__origin__, ".node")}-shm-reader.node`)) as {
  open(name: string): object;
  readInto(handle: object, destination: ArrayBuffer, lastSeq: bigint): ReadResult | { closed: true } | null;
  close(handle: object): void;
};

export const WIDTH = 64;
export const HEIGHT = 4;
const STRIDE = WIDTH * 4;
const BYTES = HEIGHT * STRIDE;

/** RGBA frame at `baseline` with pixel `spot` brighter by 60, or a flat colour. */
export function frame(baseline: number, spot = -1, colour?: number[]): Uint8Array {
  return Uint8Array.from({ length: BYTES }, (_, i) =>
    colour ? colour[i % 4]! : i % 4 === 3 ? 255 : baseline + (Math.floor(i / 4) === spot ? 60 : 0));
}

export class BrickPipe {
  readonly source: string;
  readonly pipe: string;
  private connection: ReturnType<typeof Pipe.connect>;
  private handle: object;
  private sequence = 0n;
  private readonly destination = new ArrayBuffer(BYTES);

  constructor(name: string, kind: "raster-stack" | "alternating", params: Record<string, unknown>) {
    this.source = `test/${name}/source`;
    this.pipe = `test/${name}/result`;
    assert.equal(createSource(this.source), true);
    advertise({ id: this.pipe, width: WIDTH, height: HEIGHT, stride: STRIDE, bytesPerFrame: BYTES, channels: 4, pixelFormat: "RGBA8", dtype: "U8", ringDepth: 4 });
    assert.equal(attachBrick(kind, this.pipe, { inputs: [this.source], params }), true);
    this.connection = Pipe.connect(this.pipe);
    this.handle = reader.open(this.connection.shmName);
  }

  /** Pushes one camera frame stamped `deviceTimestamp` and returns the brick's output for it. */
  async push(deviceTimestamp: bigint, buffer: Uint8Array): Promise<Uint8Array> {
    assert.equal(Testing.pushFrame(this.source, { buffer, width: WIDTH, height: HEIGHT, originX: 0, originY: 0, deviceTimestamp }), true);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const result = reader.readInto(this.handle, this.destination, this.sequence);
      if (result && !("closed" in result)) {
        this.sequence = result.seq;
        assert.equal(result.meta.deviceTimestamp, deviceTimestamp);
        return new Uint8Array(this.destination).slice();
      }
      await delay(1);
    }
    assert.fail(`frame at ${deviceTimestamp} never reached ${this.pipe}`);
  }

  /** Detaches the brick, leaving the synthetic camera. */
  detach() {
    reader.close(this.handle);
    Pipe.disconnect(this.pipe, this.connection.epoch);
    detachBrick(this.pipe);
    close(this.pipe);
    drop(this.pipe);
  }

  release() {
    this.detach();
    releaseSource(this.source);
  }
}

/** Red channel of pixels 0..n-1. */
export const bands = (output: Uint8Array, n: number) => Array.from({ length: n }, (_, i) => output[i * 4]!);
