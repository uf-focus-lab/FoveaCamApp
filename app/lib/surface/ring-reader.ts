// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The native ring reader as the surface worker uses it, and the service that
// copies frames for the page's own readers: they ask over a port and get their
// buffer back filled. spec: docs/spec/orchestration/orchestrator-protocol.md#shm-client
import type { FramePayload } from "@lib/orchestrator/protocol.js";
import type { RingGrants } from "./ring-grants.js";
import { withShmReadResult, type ShmReadResult } from "@lib/orchestrator/frame-payload.js";
import {
  PIPE_READ,
  PIPE_READ_DONE,
  PIPE_READ_SEQ,
  PIPE_READ_SEQ_DONE,
  PIPE_RELEASE,
  pipeReadFrameFields,
  SHM_READ,
  SHM_READ_DONE,
  type PipeReadRequest,
  type PipeReadSeqRequest,
  type PipeRelease,
  type ShmReadRequest,
} from "@lib/orchestrator/shm-messages.js";

export type ReaderHandle = object;
/** A closed pipe read: explicit signal, distinct from `null` (no new
 *  frame) — the reader addon returns this once the publisher sets state=CLOSED. */
export type ReaderClosed = { closed: true };
/** FIFO reader outcomes: `wantSeq` isn't
 *  published yet (poll again), or its ring slot was recycled (jump to
 *  `oldestSeq`, drop-account the gap). Ok/Closed reuse the readInto shapes. */
type ReaderNotYet = { notYet: true };
type ReaderGone = { gone: true; oldestSeq: bigint };
export type ReaderAddon = {
  open(seg: string): ReaderHandle;
  readInto(
    handle: ReaderHandle,
    dest: ArrayBuffer,
    lastSeq: bigint,
  ): ShmReadResult | ReaderClosed | null;
  readSeqInto(
    handle: ReaderHandle,
    dest: ArrayBuffer,
    wantSeq: bigint,
  ): ShmReadResult | ReaderNotYet | ReaderGone | ReaderClosed | null;
  close(handle: ReaderHandle): void;
};

export const isClosed = (r: unknown): r is ReaderClosed =>
  typeof r === "object" && r !== null && (r as ReaderClosed).closed === true;
const isNotYet = (r: unknown): r is ReaderNotYet =>
  typeof r === "object" && r !== null && (r as ReaderNotYet).notYet === true;
const isGone = (r: unknown): r is ReaderGone =>
  typeof r === "object" && r !== null && (r as ReaderGone).gone === true;

export function serveRingReads(reader: ReaderAddon, port: MessagePort, grants?: RingGrants): void {
  const handles = new Map<string, { gen: number; handle: ReaderHandle }>();

  function handleFor(seg: string, gen: number): ReaderHandle {
    const cached = handles.get(seg);
    if (cached?.gen === gen) return cached.handle;
    if (cached) reader.close(cached.handle);
    const handle = reader.open(seg);
    handles.set(seg, { gen, handle });
    return handle;
  }

  function readShmFrame(payload: FramePayload, dest: ArrayBuffer): FramePayload | null {
    if (!payload.shm) return null;
    const handle = handleFor(payload.shm.seg, payload.shm.gen);
    const lastSeq = payload.shm.seq > 0n ? payload.shm.seq - 1n : 0n;
    const result = reader.readInto(handle, dest, lastSeq);
    if (!result || isClosed(result)) return null;
    return withShmReadResult(
      payload as FramePayload & { shm: NonNullable<FramePayload["shm"]> },
      dest,
      result,
    );
  }

  // Pipe consumer reads: keyed by segment NAME with a consumer-tracked
  // lastSeq (no per-frame descriptor). Handles cached by name; the reader addon
  // reuses the transferred `buffer` as its dest.
  const pipeHandles = new Map<string, ReaderHandle>();

  function pipeHandleFor(shmName: string): ReaderHandle {
    let handle = pipeHandles.get(shmName);
    if (!handle) {
      handle = reader.open(shmName);
      pipeHandles.set(shmName, handle);
    }
    return handle;
  }

  function releasePipeHandle(shmName: string): void {
    const handle = pipeHandles.get(shmName);
    if (!handle) return;
    pipeHandles.delete(shmName);
    reader.close(handle);
  }

  function handlePipeRead(port: MessagePort, msg: PipeReadRequest): void {
    try {
      const handle = pipeHandleFor(msg.shmName);
      const result = reader.readInto(handle, msg.buffer, msg.lastSeq);
      if (isClosed(result)) {
        // Drop the cached handle so a re-advertised pipe re-opens fresh.
        releasePipeHandle(msg.shmName);
        port.postMessage({ kind: PIPE_READ_DONE, id: msg.id, buffer: msg.buffer, closed: true }, [
          msg.buffer,
        ]);
        return;
      }
      port.postMessage(
        {
          kind: PIPE_READ_DONE,
          id: msg.id,
          buffer: msg.buffer,
          ...pipeReadFrameFields(result),
        },
        [msg.buffer],
      );
    } catch (error) {
      port.postMessage(
        {
          kind: PIPE_READ_DONE,
          id: msg.id,
          buffer: msg.buffer,
          error: error instanceof Error ? error.message : String(error),
        },
        [msg.buffer],
      );
    }
  }

  // FIFO consumer reads: the recorder/capture
  // node asks for a SPECIFIC `wantSeq` via `readSeqInto` (ordered, lossless-
  // within-a-ring). Shares the same by-name handle cache + transferred buffer as
  // the latest-wins path; only the classification (notYet / gone+oldestSeq /
  // closed / frame) differs. The reader addon reuses `buffer` as its dest,
  // so nothing is copied beyond the ring→buffer memcpy inside the addon.
  function handlePipeReadSeq(port: MessagePort, msg: PipeReadSeqRequest): void {
    try {
      const handle = pipeHandleFor(msg.shmName);
      const result = reader.readSeqInto(handle, msg.buffer, msg.wantSeq);
      if (isClosed(result)) {
        // Drop the cached handle so a re-advertised pipe re-opens fresh.
        releasePipeHandle(msg.shmName);
        port.postMessage(
          { kind: PIPE_READ_SEQ_DONE, id: msg.id, buffer: msg.buffer, closed: true },
          [msg.buffer],
        );
        return;
      }
      if (isNotYet(result)) {
        port.postMessage(
          { kind: PIPE_READ_SEQ_DONE, id: msg.id, buffer: msg.buffer, notYet: true },
          [msg.buffer],
        );
        return;
      }
      if (isGone(result)) {
        port.postMessage(
          {
            kind: PIPE_READ_SEQ_DONE,
            id: msg.id,
            buffer: msg.buffer,
            gone: true,
            oldestSeq: result.oldestSeq,
          },
          [msg.buffer],
        );
        return;
      }
      // `null` (torn read) → no seq: the consumer retries the same wantSeq.
      port.postMessage(
        {
          kind: PIPE_READ_SEQ_DONE,
          id: msg.id,
          buffer: msg.buffer,
          ...pipeReadFrameFields(result),
        },
        [msg.buffer],
      );
    } catch (error) {
      port.postMessage(
        {
          kind: PIPE_READ_SEQ_DONE,
          id: msg.id,
          buffer: msg.buffer,
          error: error instanceof Error ? error.message : String(error),
        },
        [msg.buffer],
      );
    }
  }

  function handleReadMessage(port: MessagePort, data: unknown): void {
    const msg = data as
      | ShmReadRequest
      | PipeReadRequest
      | PipeReadSeqRequest
      | PipeRelease
      | undefined;
    if (msg?.kind === PIPE_RELEASE) return releasePipeHandle(msg.shmName);
    if (msg?.kind === PIPE_READ_SEQ) return handlePipeReadSeq(port, msg);
    if (msg?.kind === PIPE_READ) return handlePipeRead(port, msg);
    if (msg?.kind !== SHM_READ) return;
    try {
      const payload = readShmFrame(msg.payload, msg.buffer);
      port.postMessage(
        {
          kind: SHM_READ_DONE,
          id: msg.id,
          payload,
          buffer: payload?.data ?? msg.buffer,
        },
        [payload?.data ?? msg.buffer],
      );
    } catch (error) {
      port.postMessage(
        {
          kind: SHM_READ_DONE,
          id: msg.id,
          payload: null,
          buffer: msg.buffer,
          error: error instanceof Error ? error.message : String(error),
        },
        [msg.buffer],
      );
    }
  }

  const receive = (data: unknown) => handleReadMessage(port, data);
  const ringOf = (data: unknown) => {
    const msg = data as ShmReadRequest | PipeReadRequest | PipeReadSeqRequest | undefined;
    return msg?.kind === SHM_READ ? msg.payload.shm?.seg : msg?.kind === PIPE_READ || msg?.kind === PIPE_READ_SEQ ? msg.shmName : undefined;
  };
  const take = grants?.gate(ringOf, receive) ?? receive;
  port.onmessage = (message) => take(message.data);
  port.start();
}
