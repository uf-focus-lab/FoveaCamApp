// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// See the project root for the full license.
//
// Drive the receiver over a PTY with replies a real controller would never
// send: duplicates, truncations, wrong sizes, wrong properties. Then close,
// hang up, overflow and clean up with requests in flight.
import assert from "node:assert/strict";
import { closeSync, writeSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { cleanup } from "core";
import { __serialTestPty, type ControllerState, Device, Protocol } from "core/Controller";
import { Method, Prop, frame, state } from "./support/wire.ts";

if (process.platform === "win32") {
  console.log("57-serial-lifecycle: skipped (requires openpty)");
  process.exit(0);
}

const ack = (prop: number, seq: number, payload: Uint8Array | number[] = []) =>
  frame(Method.ACK, prop, seq, Buffer.from(payload));

const pty = __serialTestPty();
const device = new Device(pty.path);
try {
  const incompatible = device.verifyVersion();
  writeSync(pty.fd, ack(Prop.VERSION, 1, [3, 4, 0]));
  await assert.rejects(incompatible, /Flash firmware 4\.0\.0/);

  const version = device.verifyVersion();
  const truncated = Buffer.from([4, 1, 0]);
  writeSync(pty.fd, Buffer.concat([truncated, ack(Prop.VERSION, 2, [4, 0, 0])]));
  assert.deepEqual(await version, { major: 4, minor: 0, patch: 0 });

  // A duplicate reply finds no request and changes nothing.
  const read = device.state();
  const reply = ack(Prop.STATE, 3, state({ enabled: true, disarm: 2, bias: 30000, now: 123n }));
  writeSync(pty.fd, Buffer.concat([reply, reply]));
  const s = await read;
  assert.deepEqual([s.enabled, s.disarm, s.bias, s.now], [true, "lease", 30000, 123n]);

  await assert.rejects(
    (() => {
      const p = device.state();
      writeSync(pty.fd, ack(Prop.STATE, 4, [1, 2, 3]));
      return p;
    })(),
    /Malformed STATE reply/,
  );

  const refused = device.setBias(30000);
  writeSync(
    pty.fd,
    frame(Method.REJ, Prop.BIAS, 5, Buffer.concat([Buffer.from([Protocol.Status.Throttled]), Buffer.from("Arbitrary wording")])),
  );
  await assert.rejects(refused, { code: Protocol.Status.Throttled, status: "Throttled", message: "Arbitrary wording" });

  const crossed = device.setLogLevel("WARN");
  writeSync(pty.fd, ack(Prop.STATE, 6, state({})));
  await assert.rejects(crossed, /Unexpected response ACK:STATE/);

  // A reply dispatched before close still settles; pending requests reject;
  // a push already queued loses its subscription.
  let pushes = 0;
  device.onState(() => pushes++);
  const answered = device.setLogLevel("INFO");
  const unanswered = device.state();
  const before = device.stats.rxPackets;
  writeSync(pty.fd, Buffer.concat([ack(Prop.LOG_LEVEL, 7, [3]), frame(Method.SYN, Prop.STATE, 0, state({}))]));
  const until = performance.now() + 2000;
  while (device.stats.rxPackets < before + 2) assert(performance.now() < until, "receiver did not read replies");
  device.close();
  device.close();
  assert.equal(device.stats.inFlight, 0);
  assert.equal(await answered, "INFO");
  await assert.rejects(unanswered, /closed/);
  assert.equal(pushes, 0);
} finally {
  device.close();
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
  const pending = device.state();
  closeSync(peer.fd);
  await assert.rejects(pending, /closed/);
  assert.match(await closed, /./);
  assert.equal(device.connected, false);
  await assert.rejects(device.state(), /closed/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls, 1);
  device.close();
}

// A peer that never reads: the kernel queue fills, then the transmit tail,
// and the excess rejects at once. Every request settles exactly once.
{
  const peer = __serialTestPty();
  const device = new Device(peer.path);
  const settled: string[] = [];
  const all: Promise<unknown>[] = [];
  for (let i = 0; i < 64000 && !settled.some((r) => /TX queue full/.test(r)); i++) {
    all.push(device.state().then(
      () => settled.push("ok"),
      (e: Error) => settled.push(e.message),
    ));
    if (i % 1000 === 999) await new Promise((r) => setImmediate(r));
  }
  assert(device.stats.txQueuedBytes > 0, "the transmit tail holds the backlog");
  assert(settled.some((r) => /TX queue full/.test(r)), "overflow rejects with the queue-full reason");
  device.close();
  await Promise.all(all);
  assert.equal(settled.length, all.length);
  assert(settled.every((r) => /TX queue full|closed/.test(r)));
  closeSync(peer.fd);
}

// The kernel queue stays full past the tail-flush window, then drains: the
// abandoned tail is cut and the final silent ENABLE off still arrives intact.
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
  for (let i = 0; i < 20000 && device.stats.txQueuedBytes === 0; i++) device.state().catch(() => {});
  for (let i = 0; i < 64; i++) device.state().catch(() => {});
  assert(device.stats.txQueuedBytes > 0, "the kernel queue never filled");
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  device.close();
  const wire = Buffer.from(await received);
  await reader.terminate();
  const disable = frame(Method.SET, Prop.ENABLE, 0, Buffer.from([0, 0]));
  assert.deepEqual(wire.subarray(wire.length - disable.length - 1), Buffer.concat([Buffer.from([0]), disable]));
  closeSync(peer.fd);
}

// Env cleanup discards queued and pending requests without entering JS.
// Node then exits naturally, which catches leaked loop references.
const other = __serialTestPty();
const pending = new Device(other.path);
let late: ControllerState | null = null;
void pending.state().then((s) => (late = s));
void pending.state();
writeSync(other.fd, ack(Prop.STATE, 1, state({ enabled: true })));
const deadline = performance.now() + 2000;
while (pending.stats.inFlight !== 1) assert(performance.now() < deadline, "receiver did not retire reply");
cleanup();
assert.equal(pending.stats.inFlight, 0);
assert.equal(late, null);
closeSync(other.fd);
console.log("57-serial-lifecycle: bad replies, close, hang-up, overflow, final disable and cleanup OK");
