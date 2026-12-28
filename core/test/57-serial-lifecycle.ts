// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// See the project root for the full license.
//
// Drive the receiver over a PTY with replies a real controller would never
// send: duplicates, truncations, wrong sizes, wrong properties, an earlier
// session's backlog and a flood of stale replies. Then close, hang up,
// overflow and clean up with requests in flight.
import assert from "node:assert/strict";
import { closeSync, readSync, writeSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { cleanup } from "core";
import {
  __linkSelfTest,
  __serialTermios,
  __serialTestPty,
  type ControllerError,
  type ControllerState,
  Device,
  Protocol,
} from "core/Controller";
import { ScriptedController, ack, writeAll } from "./support/scripted-controller.ts";
import { Method, Prop, type Packet, cobs, crc16, frame, split, state, uncobs } from "./support/wire.ts";

if (process.platform === "win32") {
  console.log("57-serial-lifecycle: skipped (requires openpty)");
  process.exit(0);
}

// The requests the Device wrote to the controller side of a pty, in order.
// Sequence numbers start at a random point, so replies echo what was read.
function requests(fd: number) {
  const queued: Packet[] = [];
  let pending = Buffer.alloc(0);
  const chunk = Buffer.alloc(4096);
  return (prop: number): Packet => {
    for (const until = performance.now() + 2000; ; ) {
      const index = queued.findIndex((p) => p.prop === prop);
      if (index >= 0) return queued.splice(index, 1)[0];
      assert(performance.now() < until, `no request for property ${prop}`);
      try {
        const n = readSync(fd, chunk);
        const { packets, rest } = split(Buffer.concat([pending, chunk.subarray(0, n)]));
        queued.push(...packets);
        pending = Buffer.from(rest);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
      }
    }
  };
}

// `frame` with its checksum broken.
const corrupted = (method: number, prop: number, seq: number, payload: Uint8Array | number[] = []) => {
  const good = frame(method, prop, seq, Buffer.from(payload));
  const decoded = uncobs(good.subarray(0, good.length - 1))!;
  decoded[0] ^= 1;
  return cobs(decoded);
};

const lost = (e: ControllerError) => e.failure === "lost";

const pty = __serialTestPty();
const device = new Device(pty.path);
const next = requests(pty.fd);
try {
  const incompatible = device.verifyVersion();
  writeSync(pty.fd, ack(Prop.VERSION, next(Prop.VERSION).seq, [3, 4, 0]));
  await assert.rejects(incompatible, /Flash firmware 4\.5\.0/);

  const version = device.verifyVersion();
  const truncated = Buffer.from([4, 5, 0]);
  writeSync(pty.fd, Buffer.concat([truncated, ack(Prop.VERSION, next(Prop.VERSION).seq, [4, 5, 0])]));
  assert.deepEqual(await version, { major: 4, minor: 5, patch: 0 });

  // A duplicate reply finds no request and changes nothing.
  const read = device.state();
  const reply = ack(Prop.STATE, next(Prop.STATE).seq, state({ enabled: true, disarm: 2, bias: 30000, now: 123n }));
  writeSync(pty.fd, Buffer.concat([reply, reply]));
  const s = await read;
  assert.deepEqual([s.enabled, s.disarm, s.bias, s.now], [true, "lease", 30000, 123n]);

  await assert.rejects(
    (() => {
      const p = device.state();
      writeSync(pty.fd, ack(Prop.STATE, next(Prop.STATE).seq, [1, 2, 3]));
      return p;
    })(),
    /Malformed STATE reply/,
  );

  const refused = device.setBias(30000);
  writeSync(
    pty.fd,
    frame(
      Method.REJ,
      Prop.BIAS,
      next(Prop.BIAS).seq,
      Buffer.concat([Buffer.from([Protocol.Status.Throttled]), Buffer.from("Arbitrary wording")]),
    ),
  );
  await assert.rejects(refused, { code: Protocol.Status.Throttled, status: "Throttled", message: "Arbitrary wording" });

  const crossed = device.setLogLevel("WARN");
  writeSync(pty.fd, ack(Prop.STATE, next(Prop.LOG_LEVEL).seq, state({})));
  await assert.rejects(crossed, /Unexpected response ACK:STATE/);

  // A flood of replies no request awaits, with the replies to requests in
  // flight buried inside: the stale ones are counted and dropped, the live
  // ones answer their own requests.
  {
    const answered: Buffer[] = [];
    for (let i = 0; i < 256; i++) {
      const p = device.state();
      answered.push(ack(Prop.STATE, next(Prop.STATE).seq, state({ now: BigInt(i) })));
      writeSync(pty.fd, answered[i]);
      assert.equal((await p).now, BigInt(i));
    }
    const live = [7n, 8n, 9n].map((now) => ({ now, read: device.state(), seq: next(Prop.STATE).seq }));
    const stale = Array.from({ length: 40 }, () => answered).flat();
    live.forEach(({ now, seq }, i) => stale.splice((i + 1) * 2500, 0, ack(Prop.STATE, seq, state({ now }))));
    const staleBefore = device.stats.staleReplies;
    const t0 = performance.now();
    writeAll(pty.fd, Buffer.concat(stale));
    for (const { now, read } of live) assert.equal((await read).now, now);
    const settle = performance.now() + 2000;
    while (device.stats.staleReplies - staleBefore < 256 * 40) {
      assert(performance.now() < settle, "stale replies were not all dropped");
      await new Promise((r) => setTimeout(r, 5));
    }
    const ms = performance.now() - t0;
    assert.equal(device.stats.staleReplies - staleBefore, 256 * 40);
    assert.equal(device.stats.inFlight, 0);
    assert(ms < 1500, `10240 stale replies took ${ms.toFixed(0)} ms`);

    // A request sent right behind a flood is answered.
    writeAll(pty.fd, Buffer.concat(stale.slice(0, 2000)));
    const behind = device.state();
    writeSync(pty.fd, ack(Prop.STATE, next(Prop.STATE).seq, state({ now: 42n })));
    assert.equal((await behind).now, 42n);
    assert.equal(device.stats.lostReplies, 0);
  }

  // Replies come in request order, so the answer to a later request proves
  // an earlier one lost: it fails with failure "lost" at once, here after a
  // corrupted frame took its reply, and the link carries on.
  {
    const corruptBefore = device.stats.rxCorrupted;
    const first = device.state();
    const second = device.state();
    const firstSeq = next(Prop.STATE).seq;
    const secondSeq = next(Prop.STATE).seq;
    const t0 = performance.now();
    writeSync(
      pty.fd,
      Buffer.concat([corrupted(Method.ACK, Prop.STATE, firstSeq, state({})), ack(Prop.STATE, secondSeq, state({ now: 5n }))]),
    );
    await assert.rejects(first, lost);
    assert((await second).now === 5n);
    assert(performance.now() - t0 < 200, "the lost reply surfaced at once");
    assert.equal(device.stats.rxCorrupted, corruptBefore + 1);
    assert.equal(device.stats.lostReplies, 1);
    const after = device.state();
    writeSync(pty.fd, ack(Prop.STATE, next(Prop.STATE).seq, state({ now: 6n })));
    assert.equal((await after).now, 6n);
  }

  // Two replies merged by a lost delimiter fail the CRC as one frame; both
  // requests surface as lost once the next reply arrives.
  {
    assert.equal(crc16(Buffer.from("123456789")), 0x29b1);
    const corruptBefore = device.stats.rxCorrupted;
    const reads = [device.state(), device.state(), device.state()];
    const seqs = reads.map(() => next(Prop.STATE).seq);
    const a = ack(Prop.STATE, seqs[0], state({ now: 1n }));
    const b = ack(Prop.STATE, seqs[1], state({ now: 2n }));
    writeSync(pty.fd, Buffer.concat([a.subarray(0, a.length - 1), b, ack(Prop.STATE, seqs[2], state({ now: 3n }))]));
    await assert.rejects(reads[0], lost);
    await assert.rejects(reads[1], lost);
    assert.equal((await reads[2]).now, 3n);
    assert.equal(device.stats.rxCorrupted, corruptBefore + 1);
    assert.equal(device.stats.lostReplies, 3);
  }

  // Motion-path requests (HALT, SEGMENTS, TRIGGERS) fail with "lost" within
  // the motion deadline when their reply is corrupted or never comes.
  {
    assert(device.stats.motionDeadlineMs >= 50 && device.stats.motionDeadlineMs <= 250);
    const t0 = performance.now();
    const native = __linkSelfTest(device);
    writeSync(pty.fd, ack(Prop.HALT, next(Prop.HALT).seq, Buffer.alloc(28)));
    writeSync(pty.fd, corrupted(Method.ACK, Prop.SEGMENTS, next(Prop.SEGMENTS).seq, Buffer.alloc(23)));
    next(Prop.TRIGGERS);
    const r = await native;
    const ms = performance.now() - t0;
    assert.equal(r.halt.error, null);
    assert.equal(r.segments.error?.failure, "lost");
    assert.equal(r.triggers.error?.failure, "lost");
    assert(ms < device.stats.motionDeadlineMs + 150, `lost after ${ms.toFixed(0)} ms`);
    assert.equal(device.stats.lostReplies, 5);
    // The link checks that the controller still answers.
    writeSync(pty.fd, ack(Prop.STATE, next(Prop.STATE).seq, state({})));
    const after = device.state();
    writeSync(pty.fd, ack(Prop.STATE, next(Prop.STATE).seq, state({ now: 7n })));
    assert.equal((await after).now, 7n);
  }

  // The flush of an old USB buffer repeats pushes: a STATE or FAULT no newer
  // than the last of its kind reaches no listener.
  {
    const states: bigint[] = [], faults: [string, string | null, bigint][] = [];
    device.onState((s) => states.push(s.now));
    device.onFault((f) => faults.push([f.kind, f.lane, f.at]));
    const fault = (kind: number, lane: number, at: bigint) => {
      const b = Buffer.alloc(20);
      b[0] = kind;
      b[1] = lane;
      b.writeUInt16LE(1, 2);
      b.writeBigUInt64LE(at, 4);
      return frame(Method.SYN, Prop.FAULT, 0, b);
    };
    const push = (now: bigint) => frame(Method.SYN, Prop.STATE, 0, state({ now }));
    const { stalePushes } = device.stats;
    writeSync(pty.fd, Buffer.concat([
      push(100n), fault(1, 0, 90n), fault(4, 0xff, 80n), fault(1, 1, 90n),
      push(100n), push(60n), fault(1, 0, 90n), fault(4, 0xff, 70n),
      fault(1, 0, 110n), push(120n),
    ]));
    for (const t0 = performance.now(); !states.includes(120n) && performance.now() - t0 < 2000; ) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(states, [100n, 120n]);
    assert.deepEqual(faults, [["underrun", "L", 90n], ["lateTick", null, 80n], ["underrun", "R", 90n], ["underrun", "L", 110n]]);
    assert.equal(device.stats.stalePushes - stalePushes, 4);
  }

  // A reply dispatched before close still settles; pending requests reject;
  // a push already queued loses its subscription.
  let pushes = 0;
  device.onState(() => pushes++);
  const answered = device.setLogLevel("INFO");
  const answeredSeq = next(Prop.LOG_LEVEL).seq;
  const unanswered = device.state();
  const before = device.stats.rxPackets;
  writeSync(pty.fd, Buffer.concat([ack(Prop.LOG_LEVEL, answeredSeq, [3]), frame(Method.SYN, Prop.STATE, 0, state({ now: 130n }))]));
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

// A controller that holds back the last 90 bytes it received answers every
// request late: the link drops by name. A lone lost or corrupted reply and a
// long STORE do not count.
{
  const pty = new ScriptedController();
  const device = new Device(pty.path);
  const closed = new Promise<string>((resolve) => device.onClosed(resolve));
  const { inbox } = pty;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    pty.answers = (p) => p.prop !== Prop.TRIGGERS;
    const native = await __linkSelfTest(device);
    assert.equal(native.triggers.error?.failure, "lost");
    await sleep(1500);
    assert(device.connected, "one lost reply keeps the link");

    // Drivers off, nothing else asked: the reply to one STATE is corrupted.
    let spoiled = 0;
    pty.answers = (p) => {
      if (p.prop !== Prop.STATE || spoiled++) return true;
      writeSync(pty.fd, corrupted(Method.ACK, p.prop, p.seq, state({})));
      return false;
    };
    await assert.rejects(device.state(), lost);
    await sleep(1500);
    assert(device.connected, "one corrupted reply with drivers off keeps the link");
    assert.equal(spoiled, 2, "one probe answers");

    let store: Packet | null = null;
    pty.answers = (p) => (p.prop === Prop.STORE ? ((store = p), false) : !store);
    const listed = device.store("list", Buffer.from([0])).catch((e: Error) => e);
    const behind = device.state();
    await sleep(1800);
    assert(device.connected, "a long STORE keeps the link");
    writeSync(pty.fd, frame(Method.REJ, Prop.STORE, store!.seq, Buffer.from([17])));
    for (const p of inbox.slice(inbox.indexOf(store!) + 1)) writeSync(pty.fd, ack(p.prop, p.seq, state({})));
    store = null;
    pty.answers = () => true;
    await listed;
    await behind;
    await sleep(1500);
    assert(device.connected, "the link stays after a long STORE");

    pty.answers = () => true;
    pty.held = 90;
    const t0 = performance.now();
    const disable = device.disable();
    const read = device.state();
    await assert.rejects(disable, /closed: the controller answers late/);
    await assert.rejects(read, /closed: the controller answers late/);
    const ms = performance.now() - t0;
    assert(ms > 1000 && ms < 2000, `dropped after ${ms.toFixed(0)} ms`);
    assert.match(await closed, /answers late/);
    assert(!device.connected);
    pty.held = 0;
    await sleep(20);
    const last = inbox.at(-1)!;
    assert(last.prop === Prop.ENABLE && last.seq === 0 && last.payload[0] === 0, "the drop disables the controller");
    await assert.rejects(device.state(), /closed/);
  } finally {
    device.close();
    pty.close();
  }
}

// Requests issued back to back are all in flight at once and settle in the order
// they were issued. A burst past the kernel's queue waits in the link and goes
// out by itself once the controller reads again.
{
  const pty = new ScriptedController();
  const device = new Device(pty.path);
  const settled: number[] = [];
  const issue = (i: number) => device.state().then(() => settled.push(i));
  try {
    pty.reads = false;
    const N = 128;
    const few = Array.from({ length: N }, (_, i) => issue(i));
    assert.equal(device.stats.inFlight, N, "all in flight at once");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(settled.length, 0);
    pty.reads = true;
    await Promise.all(few);
    assert.deepEqual(settled.splice(0), [...Array(N).keys()]);

    pty.reads = false;
    const many: Promise<unknown>[] = [];
    while (!device.stats.txQueuedBytes) many.push(issue(many.length));
    assert.equal(device.stats.inFlight, many.length);
    pty.reads = true;
    await Promise.all(many);
    assert.deepEqual(settled, [...many.keys()]);
    assert.deepEqual([device.stats.txQueuedBytes, device.stats.inFlight, device.stats.lostReplies], [0, 0, 0]);
  } finally {
    device.close();
    pty.close();
  }
}

// A silent controller drops by name.
{
  const pty = __serialTestPty();
  const device = new Device(pty.path);
  const t0 = performance.now();
  await assert.rejects(device.state(), /closed: the controller answers late or not at all/);
  const ms = performance.now() - t0;
  assert(ms > 1000 && ms < 2000, `dropped after ${ms.toFixed(0)} ms`);
  device.close();
  closeSync(pty.fd);
}

// An earlier session's replies and pushes still arriving while the port opens
// are discarded before the first request: none answers it, none reaches a
// listener, and the handshake completes at once.
{
  const peer = __serialTestPty();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const earlier = Buffer.concat([
    ...Array.from({ length: 64 }, (_, i) => ack(Prop.VERSION, 1 + ((i * 1021) % 65535), [3, 4, 0])),
    frame(Method.SYN, Prop.STATE, 0, state({ enabled: true })),
  ]);
  const writer = new Worker(
    `const { workerData } = require("node:worker_threads");
     const { writeSync } = require("node:fs");
     const gate = new Int32Array(workerData.gate);
     const bytes = Buffer.from(workerData.bytes);
     Atomics.store(gate, 0, 1);
     Atomics.notify(gate, 0);
     for (const end = Date.now() + workerData.ms; Date.now() < end; ) {
       try { writeSync(workerData.fd, bytes); } catch (e) { if (e.code !== "EAGAIN" && e.code !== "EIO") throw e; }
     }`,
    { eval: true, workerData: { fd: peer.fd, gate: gate.buffer, bytes: earlier, ms: 120 } },
  );
  Atomics.wait(gate, 0, 0);
  const opened = performance.now();
  const device = new Device(peer.path);
  const openMs = performance.now() - opened;
  await new Promise((resolve) => writer.once("exit", resolve));
  assert(device.stats.rxBytes > 0, "the earlier session's bytes arrived while opening");
  assert.equal(device.stats.rxPackets, 0);
  let pushes = 0;
  device.onState(() => pushes++);
  // Linux echoed what was written before the device made the line raw.
  for (const echo = Buffer.alloc(4096); ; ) {
    try {
      if (!readSync(peer.fd, echo)) break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
      break;
    }
  }
  const next = requests(peer.fd);
  const t0 = performance.now();
  const version = device.verifyVersion();
  writeSync(peer.fd, ack(Prop.VERSION, next(Prop.VERSION).seq, [4, 5, 0]));
  assert.deepEqual(await version, { major: 4, minor: 5, patch: 0 });
  assert(performance.now() - t0 < 200, "handshake answered promptly");
  assert(openMs < 500, `open drained within its bound (${openMs.toFixed(0)} ms)`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(device.stats.staleReplies, 0);
  assert.equal(pushes, 0);
  const tio = __serialTermios(peer.fd);
  for (const off of ["IGNPAR", "PARMRK", "INPCK", "ISTRIP", "INLCR", "IGNCR", "ICRNL", "IXON", "IXOFF", "IXANY"])
    assert.equal(tio[off], false, off);
  for (const off of ["IMAXBEL", "OPOST", "ECHO", "ECHONL", "ICANON", "ISIG", "IEXTEN", "PARENB", "CSTOPB", "CRTSCTS"])
    assert.equal(tio[off], false, off);
  for (const on of ["CS8", "CREAD", "CLOCAL"]) assert.equal(tio[on], true, on);
  assert.deepEqual([tio.VMIN, tio.VTIME], [0, 0]);
  device.close();
  closeSync(peer.fd);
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
writeSync(other.fd, ack(Prop.STATE, requests(other.fd)(Prop.STATE).seq, state({ enabled: true })));
const deadline = performance.now() + 2000;
while (pending.stats.inFlight !== 1) assert(performance.now() < deadline, "receiver did not retire reply");
cleanup();
assert.equal(pending.stats.inFlight, 0);
assert.equal(late, null);
closeSync(other.fd);
console.log(
  "57-serial-lifecycle: bad replies, stale floods, lost replies, motion deadline, open drain, raw termios, close, hang-up, overflow, final disable and cleanup OK",
);
