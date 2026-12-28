// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A pty whose controller side says only what the test has it say: it models no
// firmware.
import { closeSync, readSync, writeSync } from "node:fs";
import { __serialTestPty } from "core/Controller";
import { Method, Prop, type Packet, frame, split, state } from "./wire.ts";

export const ack = (prop: number, seq: number, payload: Uint8Array | number[] = []) =>
  frame(Method.ACK, prop, seq, Buffer.from(payload));

export const writeAll = (fd: number, bytes: Buffer) => {
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
    }
  }
};

const VERSION = [4, 5, 0], HALT_ACK = Buffer.alloc(28), BASELINE = 1;

/** Acknowledges each request with zeros, or a version, at once; `answers` says which. */
export class ScriptedController {
  readonly #pty = __serialTestPty();
  readonly path = this.#pty.path;
  readonly fd = this.#pty.fd;
  /** What the host sent, in order. */
  readonly inbox: Packet[] = [];
  answers: (p: Packet) => boolean = () => true;
  /** Whether it reads at all. */
  reads = true;
  /** The last bytes received it has not looked at yet. */
  held = 0;
  #stream = Buffer.alloc(0);
  readonly #chunk = Buffer.alloc(1 << 16);
  readonly #timer = setInterval(() => this.poll(), 1);

  poll() {
    while (this.reads) {
      try {
        const n = readSync(this.fd, this.#chunk);
        if (n <= 0) break;
        this.#stream = Buffer.concat([this.#stream, this.#chunk.subarray(0, n)]);
      } catch (e) {
        if (!["EAGAIN", "EIO"].includes((e as NodeJS.ErrnoException).code!)) throw e;
        break;
      }
    }
    const ready = Math.max(0, this.#stream.length - this.held);
    const { packets, rest } = split(this.#stream.subarray(0, ready));
    this.#stream = Buffer.concat([rest, this.#stream.subarray(ready)]);
    for (const p of packets) {
      this.inbox.push(p);
      if (p.seq && this.answers(p)) this.answer(p);
    }
  }
  answer(p: Packet) {
    writeAll(this.fd, ack(p.prop, p.seq,
      p.prop === Prop.VERSION ? VERSION : p.prop === Prop.STATE ? state({}) : p.prop === Prop.HALT ? HALT_ACK
      : p.prop === Prop.ENABLE ? [p.payload[0]!, 0, BASELINE] : p.payload));
  }
  close() {
    clearInterval(this.#timer);
    closeSync(this.fd);
  }
}
