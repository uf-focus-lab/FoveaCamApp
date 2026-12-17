// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// See the project root for the full license.
//
// Drive the real receiver over a PTY. Intentionally duplicate or omit replies
// that the normal firmware simulator would send exactly once, in order.
import assert from "node:assert/strict";
import { closeSync, writeSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { cleanup } from "core";
import { __serialTestPty, Device, Protocol } from "core/Controller";

if (process.platform === "win32") {
  console.log("57-serial-lifecycle: skipped (requires openpty)");
  process.exit(0);
}

// Protocol::RawPacket XOR checksum and COBS framing for short test packets.
function reply(header: number, seq: number, payload: number[]): Buffer {
  const bytes = [header, seq & 255, seq >> 8, ...payload];
  const checksum = bytes.reduce((sum, byte) => sum ^ byte, 0);
  const encoded = [1];
  let block = 0;
  for (const byte of [checksum, ...bytes]) {
    if (byte === 0) {
      block = encoded.length;
      encoded.push(1);
    } else {
      encoded[block]++;
      encoded.push(byte);
    }
  }
  return Buffer.from([...encoded, 0]);
}

const pty = __serialTestPty();
const device = new Device(pty.path);
const ack = (seq: number, queue: number) => reply(0x39, seq, [queue]);
const fin = (seq: number, frameId: number) => reply(0x59, seq, [frameId, ...Array(35).fill(0)]);
const capture = () => device.set(Protocol.Command.Capture, { cameras: ["L"], pulseUs: 100 });
try {
  const incompatible = device.verifyVersion();
  writeSync(pty.fd, reply(0x32, 1, [3, 0, 0]));
  await assert.rejects(incompatible, /Flash firmware 3\.0\.1/);

  const version = device.verifyVersion();
  // Truncated block before a valid reply must leave the receiver usable.
  const truncated = Buffer.from([4, 1, 0]);
  writeSync(pty.fd, Buffer.concat([truncated, reply(0x32, 2, [3, 0, 1])]));
  assert.deepEqual(await version, { major: 3, minor: 0, patch: 1 });

  const request = capture();
  writeSync(pty.fd, Buffer.concat([ack(3, 1), ack(3, 2), fin(3, 12)]));
  assert.equal((await request.accepted).queue_position, 1);
  assert.equal((await request).frame_id, 12);

  // A malformed ACK rejects both phases. Its FIN cannot settle them again.
  const bad = capture();
  writeSync(pty.fd, Buffer.concat([reply(0x39, 4, []), fin(4, 21)]));
  await Promise.all([assert.rejects(bad.accepted), assert.rejects(bad)]);

  const missingAck = capture();
  const accepted = assert.rejects(missingAck.accepted, /timeout/);
  writeSync(pty.fd, fin(5, 31));
  assert.equal((await missingAck).frame_id, 31);
  await accepted;

  const refused = capture();
  const expectedReject = { code: Protocol.RejectCode.Owned, message: "Arbitrary wording" };
  const rejected = Promise.all([assert.rejects(refused.accepted, expectedReject),
    assert.rejects(refused, expectedReject)]);
  writeSync(pty.fd, reply(0x49, 6, [Protocol.RejectCode.Owned, ...Buffer.from("Arbitrary wording")]));
  await rejected;

  // Keep JS on this stack until release joins RX. The queued ACK still wins,
  // the queued SYN loses its subscription, and unfinished phases reject.
  let pushes = 0;
  device.onPush(Protocol.Command.Visit, () => pushes++);
  // This ACK has checksum 0x16 (VLNEXT on macOS). Binary tty input must
  // preserve it even with the default flags inherited from openpty.
  const partial = capture();
  const unanswered = device.get(Protocol.System.Info);
  const before = device.stats.rxPackets;
  writeSync(pty.fd, Buffer.concat([ack(7, 0x28), reply(0xfe, 0, [2])]));
  const until = performance.now() + 2000;
  while (device.stats.rxPackets < before + 2)
    assert(performance.now() < until, "receiver did not read replies");
  device.release();
  device.release();
  assert.equal(device.stats.inFlight, 0);
  await Promise.all([
    partial.accepted.then((ack) => assert.equal(ack.queue_position, 40)),
    assert.rejects(partial, /closed/),
    assert.rejects(unanswered, /closed/),
  ]);
  assert.equal(pushes, 0);
} finally {
  device.release();
  closeSync(pty.fd);
}

// The peer hangs up: pending requests fail, the device reports disconnected
// and onClosed fires exactly once.
{
  const peer = __serialTestPty();
  const device = new Device(peer.path);
  const closed = new Promise<string>((resolve) => device.onClosed(resolve));
  let calls = 0;
  void closed.then(() => calls++);
  const pending = device.get(Protocol.System.Info);
  closeSync(peer.fd);
  await assert.rejects(pending, /closed/);
  assert.match(await closed, /./);
  assert.equal(device.connected, false);
  await assert.rejects(device.get(Protocol.System.Info), /closed/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls, 1);
  device.release();
}

// The kernel queue stays full past the tail-flush window, then drains: the
// abandoned tail is cut and the final DISABLE still arrives intact.
{
  const peer = __serialTestPty();
  const device = new Device(peer.path);
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const reader = new Worker(
    `const { workerData, parentPort } = require("node:worker_threads");
     const { readSync } = require("node:fs");
     const gate = new Int32Array(workerData.gate);
     parentPort.postMessage("ready");
     Atomics.wait(gate, 0, 0);
     Atomics.wait(gate, 1, 0, workerData.delayMs);
     const chunks = [];
     const buf = Buffer.alloc(1 << 16);
     for (const end = Date.now() + 1000; Date.now() < end; ) {
       try {
         const n = readSync(workerData.fd, buf);
         if (n === 0) break;
         chunks.push(Buffer.from(buf.subarray(0, n)));
       } catch (e) {
         if (e.code !== "EAGAIN") break;
       }
     }
     parentPort.postMessage(Buffer.concat(chunks));`,
    { eval: true, workerData: { fd: peer.fd, gate: gate.buffer, delayMs: 80 } },
  );
  await new Promise((resolve) => reader.once("message", resolve));
  const received = new Promise<Uint8Array>((resolve) => reader.once("message", resolve));
  for (let i = 0; i < 20000 && device.stats.txQueuedBytes === 0; i++)
    device.get(Protocol.System.Info).catch(() => {});
  for (let i = 0; i < 64; i++) device.get(Protocol.System.Info).catch(() => {});
  assert(device.stats.txQueuedBytes > 0, "the kernel queue never filled");
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  device.release();
  const wire = Buffer.from(await received);
  await reader.terminate();
  const disable = reply(0x24, 0, [0]);
  assert.deepEqual(wire.subarray(wire.length - disable.length - 1), Buffer.concat([Buffer.from([0]), disable]));
  closeSync(peer.fd);
}

// Explicit env cleanup discards both queued and still-pending references.
// Let Node exit naturally to catch leaked loop references.
const other = __serialTestPty();
const pending = new Device(other.path);
void pending.get(Protocol.System.Info);
void pending.get(Protocol.System.Info);
writeSync(other.fd, reply(0x31, 1, [65]));
const deadline = performance.now() + 2000;
while (pending.stats.inFlight !== 1)
  assert(performance.now() < deadline, "receiver did not retire reply");
cleanup();
assert.equal(pending.stats.inFlight, 0);
closeSync(other.fd);
console.log("57-serial-lifecycle: duplicate ACK, decode failure, missing ACK, release and cleanup OK");
