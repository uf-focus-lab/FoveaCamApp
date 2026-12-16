// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import assert from "node:assert/strict";
import { Tracker } from "core";

const volts = { l: { x: 1, y: 2 }, r: { x: 3, y: 4 } };
const frame = { value: { left: volts.l, right: volts.r }, done: false };
type Iterator = {
  next(): Promise<IteratorResult<typeof frame.value>>;
  return(): Promise<IteratorResult<typeof frame.value>>;
  release(): void;
};
type Compose = {
  rebase(input: { vPid: typeof volts }): void;
  [Symbol.asyncIterator](): Iterator;
  release(): void;
};
const tracker = Tracker as unknown as { createComposeStream(): Compose };
const done = { value: undefined, done: true };

async function within<T>(promise: Promise<T>, step: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out during ${step}`)), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

for (const stop of ["return", "release iterator", "release stream"] as const) {
  const stream = tracker.createComposeStream();
  const iterator = stream[Symbol.asyncIterator]();
  try {
    const reading = iterator.next();
    stream.rebase({ vPid: volts });
    assert.deepEqual(await within(reading, "native value delivery"), frame);

    const pending = [iterator.next(), iterator.next()];
    if (stop === "return") assert.deepEqual(await iterator.return(), done);
    if (stop === "release iterator") iterator.release();
    if (stop === "release stream") stream.release();
    assert.deepEqual(await within(Promise.all(pending), stop), [done, done]);
    if (stop !== "release iterator")
      assert.deepEqual(await within(iterator.next(), `next after ${stop}`), done);
  } finally {
    iterator.release();
    stream.release();
  }
}

const stream = tracker.createComposeStream();
const cancelled = stream[Symbol.asyncIterator]();
const draining = stream[Symbol.asyncIterator]();
const observer = stream[Symbol.asyncIterator]();
try {
  // Delivery of the second update proves that the first traversed the full
  // fan-out and is buffered in the two iterators that have not read yet.
  for (let i = 0; i < 2; i++) {
    const reading = observer.next();
    stream.rebase({ vPid: volts });
    assert.equal((await within(reading, "observed native update")).done, false);
  }
  assert.deepEqual(await cancelled.return(), done);
  assert.deepEqual(await within(cancelled.next(), "next after buffered return"), done);
  stream.release();
  assert.deepEqual(await within(draining.next(), "drain first buffered value"), frame);
  assert.deepEqual(await within(draining.next(), "drain second buffered value"), frame);
  assert.deepEqual(await within(draining.next(), "finish draining"), done);
} finally {
  cancelled.release();
  draining.release();
  observer.release();
  stream.release();
}
console.log("62-async-iterator-lifecycle: delivery, pending reads, and buffered closure passed");
