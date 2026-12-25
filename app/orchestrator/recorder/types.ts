// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Shared types for the MCAP recorder: the orchestrator-side writer facade, the
// channel→writer topology seam, and the main↔worker message protocol. Vue-free
// and core-free — `writer.ts`/the worker never touch `core`; all Mat/PixelFormat
// handling stays in `index.ts` (the sink layer), so the worker host code stays a
// pure bytes-in/bytes-out pipeline.

import { FOVEA_EXTENSION } from "./schema.js";

export { FOVEA_EXTENSION, TELEMETRY_TOPIC } from "./schema.js";

/**
 * Channel→writer mapping seam. Today exactly one implementation exists —
 * `singleFileTopology`, everything into one file — but the sink resolves every
 * stream through this interface, so full-res sharding (N writer workers / N
 * files per recording) becomes a new topology implementation, additive, with no
 * sink/worker API change.
 */
export interface RecorderTopology {
  /** Stable writer key hosting a given stream/channel name. */
  writerKeyFor(stream: string): string;
  /** File name (relative to the session directory) for a writer key. */
  fileNameFor(writerKey: string): string;
  /** Writer keys to eagerly create at session start (so the container file
   *  exists from t0 even if no frame ever arrives). */
  initialWriterKeys(): readonly string[];
}

/** The default (and currently only) topology: every channel into one writer,
 *  one `<baseName>.fovea` file per recording session. */
export function singleFileTopology(baseName: string): RecorderTopology {
  return {
    writerKeyFor: () => "main",
    fileNameFor: () => `${baseName}${FOVEA_EXTENSION}`,
    initialWriterKeys: () => ["main"],
  };
}

/** Per-stream counters exposed to recording telemetry (`frames`/`dropped`/
 *  `bytes`, `fps`), plus the drop-cause split
 *  (the three add up to `dropped`). */
export interface StreamStats {
  frames: number;
  dropped: number;
  /** Drops caused by writer/encode backpressure (queue full). */
  droppedQueue: number;
  /** Drops caused by an arrival burst while the writer was between items. */
  droppedRing: number;
  /** Shed by the compressor, which fell behind the camera. */
  droppedUpstream: number;
  bytes: number;
  fps: number;
}

/** Aggregate result the worker reports back from `finalize` — after
 *  `McapWriter.end()` has written the summary/index sections. */
export interface FinalizeStats {
  /** Total MCAP messages written (bigint stringified — crosses postMessage). */
  messageCount: string;
  chunkCount: number;
  /** Bytes written to the container file. */
  bytes: number;
  /** Finalize did NOT complete cleanly: the writer wedged past the deadline or
   *  the native finalize threw, so `abort()` left a crash-shape container on
   *  disk. Absent/false = a clean finalize. The recording service reads this to
   *  surface a banner and SKIP the viewer auto-open (a truncated container reads
   *  as a normal stop otherwise). */
  truncated?: boolean;
}
