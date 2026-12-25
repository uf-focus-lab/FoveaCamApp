// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MessagePort protocol for the per-session vision worker: main brokers connect/disconnect
// and hands the worker shmName(s); the worker reads them, runs core/Vision off the main
// loop, and posts RESULTS + derived DISPLAY frames back (never touching the broker/gate).
// Fork-independent — numbers only + transferred ArrayBuffers, imports neither core nor the
// frame transport, so it compiles into both the main bundle and the worker.
// spec: docs/spec/orchestration/vision.md#vision-worker

import type { WorkloadSnapshot } from "@lib/orchestrator/stats.js";
import type { PipeHandle } from "@lib/orchestrator/pipe-contract.js";
import type { CheckerCapture } from "@lib/checker-decoder.js";

/** Pipe role, kernel-defined. The camera-triple kernels use "L"/"C"/"R";
 *  generic kernels name their inputs (template-match: "needle"/"haystack" —
 *  split-disparity-nodes proposal). Widened from the literal triple union so
 *  reusable kernels don't force camera semantics into the protocol. */
export type Role = string;

/** One camera pipe the worker reads (SHM), keyed by role. */
export type PipeInput = {
  role: Role;
  /** POSIX segment name from `connectPipe` — the worker `reader.open`s it. */
  shmName: string;
  width: number;
  height: number;
  channels: number;
  bytesPerFrame: number;
};

/** Only send the reader layout to the worker. The host owns the pipe lease. */
export function visionPipeInput(role: Role, { shmName, spec }: PipeHandle): PipeInput {
  const { width, height, channels, bytesPerFrame, maxBytes } = spec;
  return { role, shmName, width, height, channels, bytesPerFrame: maxBytes ?? bytesPerFrame };
}

/** Init: the worker opens its readers and starts its poll loop. `readerPath`
 *  is the parent-resolved shm-reader addon path (bare `require` in a worker
 *  resolves against cwd, not the app dir — see the recorder worker). */
export type VisionInit = {
  kind: "init";
  pipes: PipeInput[];
  readerPath: string;
  /** Session-specific vision params (tuning/zoom/view/target/homographies…). */
  params: Record<string, unknown>;
  /** Workload meter name (= the session's kernel GRAPH NODE id, so the stats
   *  fold onto the node badge). When set, the worker self-meters (kernel busy
   *  time, per-role input rates, latest-wins skips as drops, result rate) and
   *  posts a `stats` row ~1/s; the host splices it into
   *  `perfSnapshot.workloads`. The rig gap this closes: a kernel-bound app
   *  (disparity at ~35fps vs 60fps cameras) was INVISIBLE — converters showed
   *  60fps and nothing metered the loss point. */
  meterName?: string;
};

/** The node behind the input of this role was replaced: read its new ring. */
export type VisionInput = { kind: "input"; pipe: PipeInput };

/** Live param update (volts→homography matrices, tuning, zoom, view, target). */
export type VisionParams = { kind: "params"; params: Record<string, unknown> };

/** Terminate the poll loop + close the readers (worker exits). */
export type VisionStop = { kind: "stop" };

/** Optical decoder credit: the orchestrator finished consuming the oldest pending result. */
export type VisionResultAck = { kind: "result-ack"; hostServiceMs?: number; requestFullLayout?: true };

export type VisionCheckerCaptureRequest = {
  kind: "checker-capture";
  requestId: number;
  role: string;
  contextId: string;
  seqExact?: string;
};

export type VisionWorkerIn = VisionInit | VisionParams | VisionStop | VisionResultAck |
  VisionCheckerCaptureRequest | VisionInput;

/** One derived display frame the worker produced (e.g. disparity heatmap,
 *  sliced view). `buffer` is TRANSFERRED (neutered on the worker side) — the
 *  worker allocates a fresh buffer per posted frame. Main wraps it into a Mat
 *  for `session.frame(name, mat)`. */
export type DerivedFrame = {
  name: string;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  channels: number;
};

/** One vision tick's output: scalar RESULTS (fed to actuation/telemetry on
 *  main) + derived frames (published via `session.frame`). Latest-wins, paced
 *  by the worker's own vision throughput — NOT the camera rate. */
export type VisionResult = {
  kind: "result";
  /** Ring seq of the driving frame (for staleness/dedup on main if needed). */
  seq?: number;
  /** Camera device timestamp of the correlated frame(s). */
  deviceTimestamp?: number;
  /** Session-specific scalar results (verge error, match rects/scores, bbox…). */
  values: Record<string, unknown>;
  frames: DerivedFrame[];
  /** Ask the host to return its unpack and result callback time with the ACK. */
  timeHostService?: true;
};

/** Non-fatal worker diagnostic (surfaced to `diagnostics.report` on main). */
export type VisionError = { kind: "error"; message: string };

/** Periodic self-meter row (see `VisionInit.meterName`) — a ready
 *  `WorkloadSnapshot` the host serves via a native-probe source. */
export type VisionStats = { kind: "stats"; workload: WorkloadSnapshot };

export type VisionCheckerCapture = {
  kind: "checker-capture";
  requestId: number;
  sample: CheckerCapture | null;
};

export type VisionWorkerOut = VisionResult | VisionError | VisionStats | VisionCheckerCapture;
