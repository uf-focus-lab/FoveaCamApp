// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Renderer-side pipe consumer loop: given a PipeHandle (from connectPipe), it polls the
// segment through the preload reader addon (io.readPipe — reuses the shared buffer pool),
// tracks lastSeq itself, and emits FramePayloads to a display sink; on CLOSED it stops and
// releases its buffers. Nothing per-frame crosses the Channel. Vue-free; io is injected so
// tests drive a scripted reader.
// spec: docs/spec/orchestration/orchestrator-protocol.md#pipe-consumer

import type { FrameMeta, FramePayload } from "./protocol.js";
import type { PipeHandle } from "./pipe-contract.js";
import type { PipeReadFrame } from "./shm-client.js";

export interface PipeReaderIO {
  retainPipe?(shmName: string): () => void;
  readPipe(
    shmName: string,
    lastSeq: bigint,
    bytes: number,
  ): Promise<PipeReadFrame | "closed" | null>;
  releaseBuffer(buffer: ArrayBuffer | null | undefined): void;
}

/** Emits the latest frame (or `null` when the pipe closes) to the display. */
export type PipeFrameSink = (frame: FramePayload | null) => void;

/** One-shot notice raised after `ERROR_SURFACE_THRESHOLD` CONSECUTIVE read
 *  failures — otherwise read errors retry forever with zero signal. Fired once
 *  per streak (not per retry); re-arms after any successful read. */
export type PipeErrorSink = (info: {
  /** Consecutive failures at the moment of surfacing. */
  consecutive: number;
  /** Cumulative read failures over the consumer's life. */
  total: number;
  /** The most recent read error. */
  error: unknown;
}) => void;

/** Consecutive read failures before the loop surfaces once through `onError`. */
const ERROR_SURFACE_THRESHOLD = 10;

export interface PipeConsumer {
  /** Run one read cycle (exposed for deterministic tests + manual pacing). */
  poll(): Promise<void>;
  /** Begin polling on the animation frame (renderer only). Idempotent. */
  start(): void;
  /** Stop polling and release the displayed buffer. Idempotent. */
  stop(): void;
  readonly closed: boolean;
  /** Cumulative read failures (timeouts / transport errors). */
  readonly readErrors: number;
  /** Read failures since the last successful read (0 = healthy). */
  readonly consecutiveReadErrors: number;
}

const raf =
  typeof requestAnimationFrame !== "undefined"
    ? requestAnimationFrame
    : (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16) as unknown as number;
const cancelRaf =
  typeof cancelAnimationFrame !== "undefined"
    ? cancelAnimationFrame
    : (id: number) => clearTimeout(id);

export function createPipeConsumer(
  handle: PipeHandle,
  io: PipeReaderIO,
  sink: PipeFrameSink,
  onError?: PipeErrorSink,
): PipeConsumer {
  const { shmName, spec } = handle;
  let lastSeq = 0n;
  let displayed: ArrayBuffer | null = null;
  let releaseMapping: (() => void) | undefined;
  let closed = false;
  let running = false;
  let handle_ = 0;
  // Count read failures and surface ONCE per streak (a dead pipe must not
  // retry silently forever).
  let readErrors = 0;
  let consecutiveReadErrors = 0;
  // Bumped by stop(): an in-flight poll compares its captured value after the
  // await and, on a mismatch, RECYCLES the fresh frame instead of displaying it.
  let generation = 0;

  async function poll(): Promise<void> {
    if (closed) return;
    const gen = generation;
    releaseMapping ??= io.retainPipe?.(shmName);
    let r: PipeReadFrame | "closed" | null;
    try {
      // Buffer = the ring's SLOT size: dynamic pipes size slots to `maxBytes`
      // (max footprint), and the reader rejects any destination smaller than
      // the slot (DestTooSmall). Provisioning the nominal `bytesPerFrame` would
      // make every read of a variable-size pipe throw. Same rule the worker
      // path applies (session `connectPipe`).
      r = await io.readPipe(shmName, lastSeq, spec.maxBytes ?? spec.bytesPerFrame);
    } catch (err) {
      readErrors++;
      consecutiveReadErrors++;
      // Surface once when the streak crosses the threshold — not per retry. A
      // later successful read resets the streak, re-arming the signal.
      if (consecutiveReadErrors === ERROR_SURFACE_THRESHOLD)
        onError?.({ consecutive: consecutiveReadErrors, total: readErrors, error: err });
      return; // transport hiccup (timeout/error) — retry next tick
    }
    // A read completed (frame / null / closed) — the transport is healthy.
    consecutiveReadErrors = 0;
    // Liveness recheck: a stop() (or a close) landed while this read was in
    // flight. The sink is torn down and any `displayed` buffer was already
    // recycled by stop(), so displaying now would strand this FRESH pool buffer
    // in `displayed` (it escapes the pool). Return it instead (pool discipline).
    if (closed || generation !== gen) {
      if (r && r !== "closed") io.releaseBuffer(r.data);
      return;
    }
    if (r === "closed") {
      closed = true;
      stop();
      sink(null); // clear the display; caller disconnects
      return;
    }
    if (!r) return; // no newer frame this poll
    lastSeq = r.seq;
    // Use the frame's ACTIVE size (dynamic resize) — a fovea varies its
    // w/h inside a max ring; fall back to the spec nominal for fixed pipes.
    const width = r.width ?? spec.width;
    const height = r.height ?? spec.height;
    // Carry the producer convert cost + seqlock health the reader computed so
    // the StreamView inspector shows the same metrics on pipe streams.
    const meta: FrameMeta = { tCapture: r.tCapture, seq: Number(r.seq) };
    if (r.convertMs !== undefined) meta.convertMs = r.convertMs;
    if (r.deviceTimestamp !== undefined) meta.deviceTimestamp = r.deviceTimestamp;
    if (r.systemTimestamp !== undefined) meta.systemTimestamp = r.systemTimestamp;
    if (r.tSensor !== undefined) meta.tSensor = r.tSensor;
    const payload: FramePayload = {
      data: r.data,
      shape: [height, width],
      channels: spec.channels,
      meta,
    };
    // `.shm` lights the inspector's SHM health line (gen/retries) + the shared
    // transfer-pool counters, which the pipe path feeds too. `seg` is the pipe
    // segment name; only set once the transport actually reports a generation.
    if (r.gen !== undefined) {
      payload.shm = { seg: shmName, gen: r.gen, seq: r.seq, retries: r.retries };
    }
    // The displaced frame's buffer returns to the pool (steady state: zero
    // allocation, on the pipe path).
    if (displayed) io.releaseBuffer(displayed);
    displayed = r.data;
    sink(payload);
  }

  function loop(): void {
    if (!running) return;
    const gen = generation;
    void poll().finally(() => {
      if (running && !closed && generation === gen) handle_ = raf(loop);
    });
  }

  function stop() {
    running = false;
    generation++; // invalidate any in-flight poll's pending result
    if (handle_) cancelRaf(handle_);
    handle_ = 0;
    releaseMapping?.();
    releaseMapping = undefined;
    if (displayed) {
      io.releaseBuffer(displayed);
      displayed = null;
    }
  }

  return {
    get closed() {
      return closed;
    },
    get readErrors() {
      return readErrors;
    },
    get consecutiveReadErrors() {
      return consecutiveReadErrors;
    },
    poll,
    start() {
      if (running) return;
      running = true;
      loop();
    },
    stop,
  };
}
