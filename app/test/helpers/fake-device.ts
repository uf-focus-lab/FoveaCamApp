// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A fake serial `Controller` for controller-node tests. `enabled` follows the
// real controller: it reads true from the moment ENABLE is sent until a
// DISABLE is acknowledged, and an acknowledged DISABLE ends every stream.
// `holdEnable` / `holdDisable` park the next call so a test can act while it
// is in flight; `failEnable` / `failDisable` reject the next calls.

import { vi } from "vitest";

type Pos = { x: number; y: number };
type Pair = { left: Pos; right: Pos };

export interface Deferred {
  resolve(): void;
  reject(error: unknown): void;
}

function deferred(): Deferred & { promise: Promise<void> } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function makeFakeDevice(opts: { v2?: boolean; port?: string } = {}) {
  const parkedEnables: Array<Deferred & { promise: Promise<void> }> = [];
  const parkedDisables: Array<Deferred & { promise: Promise<void> }> = [];
  let holdNextEnable = false;
  let holdNextDisable = false;
  let enableFailures = 0;
  let disableFailures = 0;
  const streams: Array<{
    id: number;
    live: boolean;
    update: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  const sinks: Array<{ sink: { released: boolean }; streamId: number; close: ReturnType<typeof vi.fn> }> = [];

  const c = {
    port: opts.port ?? "/dev/fake",
    v2Capable: opts.v2 ?? true,
    connected: true,
    enabled: false,
    pos: { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } } as Pair,
    enable: vi.fn(async () => {
      c.enabled = true;
      if (holdNextEnable) {
        holdNextEnable = false;
        const d = deferred();
        parkedEnables.push(d);
        await d.promise;
      }
      if (enableFailures > 0) {
        enableFailures--;
        throw new Error("Request timeout");
      }
    }),
    disable: vi.fn(async () => {
      if (holdNextDisable) {
        holdNextDisable = false;
        const d = deferred();
        parkedDisables.push(d);
        await d.promise;
      }
      if (disableFailures > 0) {
        disableFailures--;
        throw new Error("Request timeout");
      }
      c.enabled = false;
      for (const s of streams) s.live = false;
    }),
    predictVolts: vi.fn((p: Pair): Pair => ({ left: { ...p.left }, right: { ...p.right } })),
    applyStreamedPos: vi.fn(),
    createStream: vi.fn(async (_initial: Pair) => {
      const h = { id: streams.length, live: true, update: vi.fn(() => true), close: vi.fn(async () => {}) };
      streams.push(h);
      return h;
    }),
    createNativeMirrorSink: vi.fn(async (_initial: Pair, _nodeId?: string) => {
      const sink = { released: false };
      const h = {
        sink,
        streamId: 7,
        close: vi.fn(async () => {
          sink.released = true;
        }),
      };
      sinks.push(h);
      return h;
    }),
    actuate: vi.fn(async (p: Pair) => ({ ...p, completeTime: 0 })),
    streams,
    sinks,
    /** Park the next `enable()` after ENABLE is "sent"; resolve via `enables`. */
    holdEnable() {
      holdNextEnable = true;
    },
    holdDisable() {
      holdNextDisable = true;
    },
    failEnable(times = 1) {
      enableFailures = times;
    },
    failDisable(times = 1) {
      disableFailures = times;
    },
    enables: parkedEnables as readonly Deferred[],
    disables: parkedDisables as readonly Deferred[],
  };
  return c;
}

export type FakeDevice = ReturnType<typeof makeFakeDevice>;

/** Let queued promise continuations and zero-delay timers run. */
export const settle = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setTimeout(r, 0));
};
