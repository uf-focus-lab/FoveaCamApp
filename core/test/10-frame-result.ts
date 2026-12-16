// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import assert from "node:assert/strict";
import { Protocol, type CaptureResult } from "core/Controller";
import { cleanup } from "core";

const sample: CaptureResult = {
  frame_id: 0xdead_beef,
  t_trigger: 0x1_0000_0010n,
  t_exposure: 0x1_0000_0100n,
  left: [0, 65535, 2048, 1],
  right: [65535, 0, 1, 65534],
};

const encoded = Protocol.Command.CaptureResult(sample);
const data = Object.getOwnPropertySymbols(encoded)
  .map(key => Reflect.get(encoded, key))
  .find(value => value instanceof ArrayBuffer);
assert(data instanceof ArrayBuffer);
const expected = Buffer.alloc(36);
expected.writeUInt32LE(sample.frame_id, 0);
expected.writeBigUInt64LE(sample.t_trigger, 4);
expected.writeBigUInt64LE(sample.t_exposure, 12);
[...sample.left, ...sample.right].forEach((v, i) => expected.writeUInt16LE(v, 20 + i * 2));
assert.deepEqual(Buffer.from(data), expected);
const decoded = Protocol.Command.CaptureResult(new Uint8Array(data));
for (const field of Object.keys(sample) as (keyof CaptureResult)[])
  assert.deepEqual(decoded[field], sample[field], field);
cleanup();
