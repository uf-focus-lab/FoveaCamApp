// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// See the project root for the full license.
//
// Drive the real receiver over a PTY. Intentionally duplicate or omit replies
// that the normal firmware simulator would send exactly once, in order.
import assert from "node:assert/strict";
import { closeSync, writeSync } from "node:fs";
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
const triggerAck = (seq: number, value: number) => reply(0x3b, seq, [value, 0, 0, 0]);
const triggerFin = (seq: number, value: number) => reply(0x5b, seq, [value, 0, 0, 0]);
try {
  const version = device.verifyVersion();
  // Truncated block before a valid reply must leave the receiver usable.
  const truncated = Buffer.from([4, 1, 0]);
  writeSync(pty.fd, Buffer.concat([truncated, reply(0x32, 1, [Protocol.System.Version.major, 0, 0])]));
  assert.equal((await version).compatible, true);

  const trigger = device.set(Protocol.Command.Trigger, 10);
  writeSync(pty.fd, Buffer.concat([triggerAck(2, 10), triggerAck(2, 11), triggerFin(2, 12)]));
  assert.equal((await trigger.accepted).valueOf(), 10);
  assert.equal((await trigger).valueOf(), 12);

  // If ACK decoding rejects both promises, FIN must leave them alone.
  const badDecoder = new Proxy(Protocol.Command.Trigger, {
    apply(target, receiver, args) {
      if (args[0] instanceof ArrayBuffer) throw new Error("bad ACK");
      return Reflect.apply(target, receiver, args);
    },
  });
  const bad = device.set(badDecoder, 20);
  writeSync(pty.fd, Buffer.concat([triggerAck(3, 20), triggerFin(3, 21)]));
  await Promise.all([assert.rejects(bad.accepted, /bad ACK/), assert.rejects(bad, /bad ACK/)]);

  const missingAck = device.set(Protocol.Command.Trigger, 30);
  writeSync(pty.fd, triggerFin(4, 31));
  assert.equal((await missingAck).valueOf(), 31);
  await assert.rejects(missingAck.accepted, /timeout/);

  // Keep JS on this stack until release joins RX. The queued ACK still wins,
  // the queued SYN loses its subscription, and unfinished phases reject.
  let pushes = 0;
  device.onPush(Protocol.Command.Visit, () => pushes++);
  // This ACK has checksum 0x16 (VLNEXT on macOS). Binary tty input must
  // preserve it even with the default flags inherited from openpty.
  const partial = device.set(Protocol.Command.Trigger, 40);
  const unanswered = device.get(Protocol.System.Info);
  const before = device.stats.rxPackets;
  writeSync(pty.fd, Buffer.concat([triggerAck(5, 40), reply(0xfe, 0, [2])]));
  const until = performance.now() + 2000;
  while (device.stats.rxPackets < before + 2)
    assert(performance.now() < until, "receiver did not read replies");
  device.release();
  device.release();
  assert.equal(device.stats.inFlight, 0);
  await Promise.all([
    partial.accepted.then((ack) => assert.equal(ack.valueOf(), 40)),
    assert.rejects(partial, /closed/),
    assert.rejects(unanswered, /closed/),
  ]);
  assert.equal(pushes, 0);
} finally {
  device.release();
  closeSync(pty.fd);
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
