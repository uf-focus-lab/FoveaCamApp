import type { PipeInput } from "./vision-worker-protocol.js";

export type ShmFrame = {
  seq: bigint;
  gen: number;
  retries: number;
  width: number;
  height: number;
  originX: number;
  originY: number;
  meta: { deviceTimestamp?: bigint; systemTimestamp?: bigint };
};

type ShmClosed = { closed: true };

/** The read-only addon in core/reader/ShmReaderAddon.cpp. */
export interface VisionShmReader {
  open(name: PipeInput["shmName"]): unknown;
  latestSeq(handle: unknown): bigint;
  readInto(handle: unknown, dst: ArrayBufferView, lastSeq: bigint): ShmFrame | ShmClosed | null;
  readSeqInto(handle: unknown, dst: ArrayBufferView, seq: bigint):
    ShmFrame | ShmClosed | { gone: true; oldestSeq: bigint } | { notYet: true } | null;
  close(handle: unknown): void;
}
