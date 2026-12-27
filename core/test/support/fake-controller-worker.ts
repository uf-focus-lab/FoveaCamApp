// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Worker thread playing a protocol 4.5.0 controller on a pty master. It keeps
// its own clock and lease, so it keeps behaving while the main thread blocks.

import { readSync, writeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { Method, Prop, type Packet, frame, split, state } from "./wire.ts";

const { fd, leaseMs, version } = workerData as { fd: number; leaseMs: number; version: number[] };
const t0 = performance.now();
const nowUs = () => BigInt(Math.round((performance.now() - t0) * 1000)) + 1_000_000n;

let enabled = false;
let disarm = 0;
let bias = 29490;
let lastAckMs = performance.now();
let stream = Buffer.alloc(0);
const received: { atMs: number; method: number; prop: number; seq: number; payload: number[] }[] = [];
const pushes: { atMs: number; disarm: number }[] = [];

const send = (bytes: Buffer) => writeSync(fd, bytes);
const ack = (p: Packet, payload: Uint8Array = Buffer.alloc(0)) => {
  lastAckMs = performance.now();
  send(frame(Method.ACK, p.prop, p.seq, payload));
};
const rej = (p: Packet, code: number, reason: string) =>
  send(frame(Method.REJ, p.prop, p.seq, Buffer.concat([Buffer.from([code]), Buffer.from(reason)])));
const snapshot = () =>
  state({
    enabled,
    disarm,
    bias,
    now: nowUs(),
    grant: 1,
    lanes: [
      [5, 9, 4092, 1, 1200, -800],
      [0, 0, 4096, 2, -300, 450],
    ],
    triggersFree: 250,
    counters: [120, 3, 7, 1],
    storeRevision: 11,
    manifestDigest: 0xdeadbeef,
    envelopePeak: [0, 1250],
    tickUs: [31, 12],
    triggerUs: 2,
    filterHz: 5000,
  });

function storeReply(p: Packet): Buffer | null {
  const op = p.payload[0];
  if (op === 0) {
    const head = Buffer.alloc(12);
    head[0] = 0;
    head.writeUInt32LE(11, 1);
    head.writeUInt32LE(0xdeadbeef, 5);
    head[9] = 1;
    head[10] = p.payload[1];
    head[11] = 1;
    const entry = Buffer.alloc(31);
    entry.writeUInt16LE(1, 0);
    entry[2] = 1;
    entry[3] = 1;
    entry.writeUInt16LE(124, 4);
    for (let i = 0; i < 16; i++) entry[6 + i] = 0xa0 + i;
    entry.writeUInt32LE(0, 22);
    entry.writeUInt32LE(0x12345678, 26);
    entry[30] = 0;
    return Buffer.concat([head, entry]);
  }
  if (op === 1) {
    const head = Buffer.alloc(11);
    head[0] = 1;
    head.writeUInt32LE(p.payload.readUInt32LE(1), 1);
    head[5] = p.payload[5];
    head.writeUInt16LE(p.payload.readUInt16LE(6), 6);
    head.writeUInt16LE(154, 8);
    head[10] = 3;
    return Buffer.concat([head, Buffer.from([7, 8, 9])]);
  }
  if (op === 2) return p.payload.subarray(0, 4);
  const reply = Buffer.alloc(9);
  reply[0] = op;
  reply.writeUInt32LE(12, 1);
  reply.writeUInt32LE(0xfeedface, 5);
  return reply;
}

function handle(p: Packet) {
  received.push({ atMs: performance.now(), method: p.method, prop: p.prop, seq: p.seq, payload: [...p.payload] });
  if (p.seq === 0) {
    if (p.method === Method.SET && p.prop === Prop.ENABLE && p.payload[0] === 0) enabled = false;
    return;
  }
  switch (p.prop) {
    case Prop.VERSION:
      return ack(p, Buffer.from(version));
    case Prop.STATE:
      return ack(p, snapshot());
    case Prop.ENABLE: {
      enabled = p.payload[0] !== 0;
      if (enabled) disarm = 0;
      else disarm = 1;
      const grant = !enabled ? 1 : p.payload[1] === 1 ? 6 : 1;
      return ack(p, Buffer.from([enabled ? 1 : 0, 0, grant]));
    }
    case Prop.BIAS:
      if (enabled) return rej(p, 4, "BIAS needs the drivers disabled");
      bias = p.payload.readUInt16LE(0);
      return ack(p, p.payload);
    case Prop.LOG_LEVEL:
      return ack(p, p.payload);
    case Prop.BIND: {
      const reply = Buffer.alloc(8);
      reply[0] = 0;
      reply[1] = 1;
      reply[2] = 2;
      reply[3] = 4;
      reply.writeUInt32LE(7, 4);
      return ack(p, reply);
    }
    case Prop.STORE: {
      const reply = storeReply(p);
      return reply ? ack(p, reply) : rej(p, 2, "unknown op");
    }
    case Prop.HALT: {
      const reply = Buffer.alloc(28);
      reply.writeBigUInt64LE(nowUs(), 0);
      reply.writeUInt32LE(9, 8);
      reply.writeUInt32LE(0, 12);
      reply.writeUInt32LE(3, 16);
      reply.writeInt16LE(1500, 20);
      reply.writeInt16LE(-300, 22);
      reply.writeInt16LE(-700, 24);
      reply.writeInt16LE(450, 26);
      return ack(p, reply);
    }
    case Prop.SEGMENTS: {
      const count = p.payload[1];
      const last = 14 + (count - 1) * 14;
      const reply = Buffer.alloc(23);
      reply[0] = p.payload[0];
      reply.writeBigUInt64LE(nowUs(), 1);
      reply.writeUInt32LE(7, 9);
      reply.writeUInt32LE(p.payload.readUInt32LE(2) + count, 13);
      reply.writeUInt16LE(4096 - count, 17);
      reply.writeInt16LE(p.payload.readInt16LE(last + 10), 19);
      reply.writeInt16LE(p.payload.readInt16LE(last + 12), 21);
      return ack(p, reply);
    }
    case Prop.TRIGGERS: {
      const reply = Buffer.alloc(14);
      reply.writeBigUInt64LE(nowUs(), 0);
      reply.writeUInt32LE(p.payload.readUInt32LE(1) + p.payload[0], 8);
      reply.writeUInt16LE(256 - p.payload[0], 12);
      return ack(p, reply);
    }
    default:
      return rej(p, 2, "unknown property");
  }
}

const chunk = Buffer.alloc(4096);
const timer = setInterval(() => {
  for (;;) {
    let n = 0;
    try {
      n = readSync(fd, chunk);
    } catch (e) {
      // EIO: on Linux, nobody has the port open.
      if (!["EAGAIN", "EIO"].includes((e as NodeJS.ErrnoException).code!)) throw e;
    }
    if (n <= 0) break;
    const { packets, rest } = split(Buffer.concat([stream, chunk.subarray(0, n)]));
    stream = Buffer.from(rest);
    packets.forEach(handle);
  }
  if (enabled && performance.now() - lastAckMs > leaseMs) {
    enabled = false;
    disarm = 2;
    pushes.push({ atMs: performance.now(), disarm });
    send(frame(Method.SYN, Prop.STATE, 0, snapshot()));
  }
}, 1);

parentPort!.on("message", (message: { cmd: string; bytes?: number[] }) => {
  if (message.cmd === "write") send(Buffer.from(message.bytes!));
  if (message.cmd === "query")
    parentPort!.postMessage({ enabled, disarm, bias, received, pushes, leaseAgeMs: performance.now() - lastAckMs });
  if (message.cmd === "quit") {
    clearInterval(timer);
    parentPort!.close();
  }
});
parentPort!.postMessage({ ready: true });
