// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Pipe contract. The orchestrator ADVERTISES typed SHM pipes; a renderer
// selects one by id, connectPipes ONCE to a PipeHandle, then reads pixels per-frame
// straight from the shared segment via the reader addon (nothing rides the Channel
// per-frame). PipeSpec IS the explicit frame typing (bytesPerFrame/dtype/pixelFormat
// declared up front, from the single schema, imported read-only). Vue-free.
// spec: docs/spec/orchestration/orchestrator-protocol.md#pipe-contract

import { cmd, defineContract } from "./protocol.js";
/** A pipe's container dtype — the graph contract's widened union (sensor
 *  dtypes + derived-pipe "F32"; see `ContainerDtype`). */
export type PipeDtype = import("./graph-contract.js").ContainerDtype;

/** Static typing of one advertised pipe. Mirrors the C++ `Pipe::PipeSpec`.
 *  A `type` (not `interface`) so it satisfies the contract's `Serializable`
 *  state constraint. */
export type PipeSpec = {
  /** Stable pipe identifier the renderer selects by (e.g. `"preview:L"`). */
  id: string;
  /** Canonical sensor format name from `docs/schema/pixel-formats` (B-owned),
   *  or a derived-pipe tag (e.g. `"Disparity32F"`). */
  pixelFormat: string;
  /** Container dtype (sensor schema dtypes + derived-pipe "F32"). */
  dtype: PipeDtype;
  width: number;
  height: number;
  channels: number;
  /** Bytes per row of the decoded frame. */
  stride: number;
  /** Authoritative frame byte size (NOMINAL/initial) — NOT inferred from shape. */
  bytesPerFrame: number;
  /** Ring slot count: small for latest-wins readers, deeper only for a worker
   *  that reads the ring in order (a capture burst). */
  ringDepth: number;
  /** Dynamic resize: the ring is sized to this MAX per-FOVEA footprint (a
   *  small hi-res crop, NOT the camera resolution — keeps N concurrent max rings
   *  bounded); each frame carries its own active w/h ≤ max. Omitted (== nominal)
   *  for fixed pipes like `camera:<serial>`. */
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
};

/** What `connectPipe` resolves to — everything a consumer needs to map + read
 *  the segment via the reader addon. `headerLayout` lets the consumer sanity-
 *  check the binary layout it's about to read (the addon also validates it
 *  natively on `open`). `epoch` is the segment generation (reuse-safe id). */
export type PipeHandle = {
  pipeId: string;
  /** POSIX segment name for `reader.open(shmName)`. */
  shmName: string;
  spec: PipeSpec;
  ringDepth: number;
  epoch: number;
  headerLayout: { layoutVersion: number; magic: string };
};

/** One advertised pipe in the discovery Record. `epoch` bumps each
 *  re-advertise of an id — the renderer detects a reused id and reconnects. */
export type PipeAdvert = {
  spec: PipeSpec;
  epoch: number;
};

export const pipes = defineContract({
  state: {
    /** Every advertised pipe, keyed by pipeId (dynamic discovery). Seeded
     *  to every subscriber (current set) + snapshot-replaced on each advertise/
     *  un-advertise (delta) — the renderer reacts to pipes appearing/vanishing
     *  at runtime by diffing this Record. */
    pipes: {} as Record<string, PipeAdvert>,
  },
  telemetry: {},
  // No per-frame frame topics: once connected, pixels flow purely through the
  // shared segment (reader addon), never the Channel.
  frames: [] as const,
  commands: {
    /** One-time handshake: validates the id against the advertised specs,
     *  ensures the publisher (refcount++), and returns the `PipeHandle`. `maxHz`
     *  is the rate the consumer can use; absent = every frame. */
    connectPipe: cmd<{ pipeId: string; maxHz?: number }, PipeHandle>(),
    /** Release a consumer (refcount--) by the epoch and `maxHz` it connected with. At zero
     *  the publisher pauses production, but the pipe stays advertised and is
     *  reconnectable. A retired epoch is a no-op. */
    disconnectPipe: cmd<{ pipeId: string; epoch: number; maxHz?: number }, void>(),
  },
});

export type PipesContract = typeof pipes;
