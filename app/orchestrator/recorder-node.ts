// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Recorder node: a thin driver over the native recorder brick (`core.Recorder.*`).
// The brick owns the whole C++ write path (producer-seam taps, drop-oldest queues,
// a writer thread hosting McapWriter); the host only connects pipes, registers the
// graph row + meter, and polls stats + frame notices on a low-rate timer.
// Pure parts (stats fold, extras dispatch) are exported + unit-tested; the native
// seam is injected so vitest never loads core.
// spec: docs/spec/orchestration/capture-recording.md#recorder-node

import { createRequire } from "node:module";
import { resolve } from "node:path";
import { registerWorkload, type WorkloadHandle } from "./metering.js";
import { registerGraphWiring, type GraphWiring } from "./graph-topology.js";
import { report } from "./diagnostics.js";
import { FreqMeter } from "@lib/util/rolling";
import type { StreamType, ContainerDtype } from "@lib/orchestrator/graph-contract.js";
import type { StreamStats, FinalizeStats } from "./recorder/types.js";
import { startRecordingTelemetry } from "./external-telemetry.js";
import type { InstanceTelemetryClient } from "../lib/telemetry/instance.js";
import type { ExposureRecord } from "core/Motion";
import { RECORDING_FORMAT_KEY, RECORDING_FORMAT_VERSION } from "@src/viewer/motion-record";
import { ExposureJoin, encodeExposureRecord, type Lane } from "./exposure-record.js";
import { motionNode } from "./motion-node.js";
import { activeControllerStore } from "./controller-store.js";

function currentBinding(): { revision: number; reassigned: number } | null {
  const binding = activeControllerStore()?.snapshot().binding;
  return binding ? { revision: binding.revision, reassigned: binding.reassigned } : null;
}
import { hostNowNs } from "./time-align.js";
import {
  FOVEA_EXTENSION,
  FOVEA_PROFILE,
  FOVEA_LIBRARY,
  SESSION_METADATA_NAME,
  FINALIZE_METADATA_NAME,
  WIDE_CAMERA_METADATA_NAME,
  RAW_FRAME_SCHEMA_NAME,
  RAW_FRAME_SCHEMA_DATA,
  RAW_FRAME_MESSAGE_ENCODING,
  DESCRIPTOR_SCHEMA_NAME,
  DESCRIPTOR_SCHEMA_DATA,
  DESCRIPTOR_MESSAGE_ENCODING,
  TELEMETRY_TOPIC,
  TELEMETRY_SCHEMA_NAME,
  TELEMETRY_SCHEMA_DATA,
  TELEMETRY_MESSAGE_ENCODING,
  EXTERNAL_TELEMETRY_RECORDING_TOPIC,
  EXTERNAL_TELEMETRY_RECORDING_SCHEMA,
  EXTERNAL_TELEMETRY_RECORDING_SCHEMA_DATA,
  JSON_SCHEMA_ENCODING,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_MAX_QUEUED_FRAMES,
  EXPOSURE_TOPIC,
  CALIBRATION_TOPIC,
  TARGETS_TOPIC,
  type RecordedRoster,
} from "./recorder/schema.js";
import { IDENTITY_CALIBRATION_ID, recordedCalibration } from "@lib/motion-calibration";
import type { Calibration } from "core/Motion";

const requireFromHere = createRequire(import.meta.url);

const TELEMETRY_DRAIN_MS = 1_000;

const delay = (ms: number) =>
  new Promise<null>((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    (t as { unref?: () => void }).unref?.();
  });

// Exported for capture-node.ts's bounded FIFO consumer (core/test/29-raw-pipe.ts
// is the canonical read-classification contract).

/** The `readSeqInto` classification: a frame (`seq`), NotYet (not published —
 *  retry), Gone (slot recycled — jump + drop-account), Closed (pipe retired —
 *  drain done), or `null` (torn seqlock read — retry the same seq). */
export type SeqRead =
  | null
  | { closed: true }
  | { notYet: true }
  | { gone: true; oldestSeq: bigint }
  | {
      seq: bigint;
      width: number;
      height: number;
      /** ACTUAL payload byte length (ring v5 `payloadBytes`); absent on v4. */
      bytes?: number;
      /** Capture-time metadata (BigInt ns; present when the source stamps it). */
      meta?: { deviceTimestamp?: bigint; systemTimestamp?: bigint };
    };

// Pure: native counters → meter stats folding (low-rate, never per frame).

/** Cumulative per-stream counters the native brick exposes (monotonic totals;
 *  `written + dropped == ingested`, `droppedQueue + droppedRing == dropped`). */
export interface StreamCounters {
  /** Frames that reached the recorder tap (admitted to the write path). */
  ingested: number;
  /** Total shed frames (accounted, never silent). */
  dropped: number;
  /** Shed while the writer was mid-encode/write (the mcap chain can't keep up:
   *  tune the queue cap / write batching). */
  droppedQueue: number;
  /** Shed while the writer was between items (an arrival burst outran the
   *  drain). */
  droppedRing: number;
  /** Frames the native writer encoded + wrote. */
  written: number;
  /** Frame payload bytes written. */
  bytes: number;
}

/** Per-stream folding state kept on the main side (last-seen totals + fps). */
export interface StreamFold {
  prev: StreamCounters;
  fps: FreqMeter;
}

/** The recording-telemetry row shape the UI expects. */
export type RecorderStreamStats = StreamStats;

/** Fold the brick's cumulative counters into the graph meter (as DELTAS) and
 *  the per-stream UI stats. Pure over the injected meter + fold state; the host
 *  drives it on the low-rate poll, so no per-frame meter traffic. */
export function foldStreamStats(
  meter: Pick<WorkloadHandle, "ingest" | "emit" | "drop">,
  folds: Map<string, StreamFold>,
  incoming: Record<string, StreamCounters>,
): Record<string, RecorderStreamStats> {
  const out: Record<string, RecorderStreamStats> = {};
  for (const [name, next] of Object.entries(incoming)) {
    let fold = folds.get(name);
    if (!fold) {
      fold = {
        prev: { ingested: 0, dropped: 0, droppedQueue: 0, droppedRing: 0, written: 0, bytes: 0 },
        fps: new FreqMeter(),
      };
      folds.set(name, fold);
    }
    const { prev } = fold;
    const dIngest = Math.max(0, next.ingested - prev.ingested);
    const dDropQueue = Math.max(0, next.droppedQueue - prev.droppedQueue);
    const dDropRing = Math.max(0, next.droppedRing - prev.droppedRing);
    const dWritten = Math.max(0, next.written - prev.written);
    const dBytes = Math.max(0, next.bytes - prev.bytes);
    if (dIngest) meter.ingest(name, dIngest);
    // Split drop causes into distinct meter reasons; they sum to the total, so
    // the drop invariant holds.
    if (dDropQueue) meter.drop("queue-overflow", dDropQueue);
    if (dDropRing) meter.drop("ring-recycled", dDropRing);
    if (dWritten) meter.emit("written", dWritten);
    if (dBytes) meter.emit("bytes", dBytes);
    for (let i = 0; i < dWritten; i++) fold.fps.tick();
    fold.prev = next;
    out[name] = {
      frames: next.written,
      dropped: next.dropped,
      droppedQueue: next.droppedQueue,
      droppedRing: next.droppedRing,
      bytes: next.bytes,
      fps: fold.fps.value,
    };
  }
  return out;
}

// Pure: per-frame metadata dispatch (extras correlation).

/** The session's per-frame handler: given a NEW frame's stream + seq + TRUSTED
 *  capture time (`tNs`, ns — device time when the source stamps it, else the
 *  container axis clock), return per-frame extras to ride the telemetry
 *  channel, or null. This `tNs` is the value future FIN pairing correlates on.
 *  NEVER blocks the frame write (the host invokes it AFTER the frame message
 *  was already written natively). */
export type OnRecordedFrame = (
  stream: string,
  seq: number,
  tNs: bigint,
) => Record<string, unknown> | null | undefined;

/** A native "new frame" notice. Two clocks travel together:
 *  - `logTimeNs` — the container time AXIS the frame was written at (the
 *    brick's steady clock, shared across every channel; the telemetry doc
 *    MUST reuse it as its message `logTime` so the viewer's relative-time seek
 *    domain stays single-clock — see viewer/source.ts).
 *  - `tNs` — the frame's TRUSTED capture time (device time when stamped, else
 *    equal to `logTimeNs`); the FIN-correlation value carried in the telemetry
 *    doc's `t` field. */
export interface FrameNotice {
  stream: string;
  seq: number;
  logTimeNs: bigint;
  tNs: bigint;
}

/** The extras message posted back (telemetry doc correlated by stream+seq).
 *  `logTimeNs` is the OWNING frame's container axis time — the telemetry
 *  message reuses it so telemetry and frames stay co-clocked (the trusted `tNs`
 *  lives in the doc `payload`, not on the message logTime). */
export interface ExtrasMessage {
  type: "extras";
  stream: string;
  seq: number;
  logTimeNs: bigint;
  payload: string;
}

/**
 * Invoke the per-frame callback for one frame and, if it returns extras, build
 * the telemetry doc (`{stream, seq, t, ...extras}`, `t` = the TRUSTED capture
 * time in SECONDS — the `telemetry` channel shape) and post it
 * with the OWNING frame's `logTimeNs` (so the telemetry message logs on the
 * same container axis as its frame). Returns the message posted (or null when
 * there are no extras / no callback). Pure over the injected callback + post
 * fn — a late/absent reply just means the frame carries no extras, never a
 * stall.
 */
export function dispatchFrame(
  onFrame: OnRecordedFrame | undefined,
  post: (m: ExtrasMessage) => void,
  notice: FrameNotice,
): ExtrasMessage | null {
  const extras = onFrame?.(notice.stream, notice.seq, notice.tNs);
  if (!extras || Object.keys(extras).length === 0) return null;
  const payload = JSON.stringify({
    stream: notice.stream,
    seq: notice.seq,
    t: Number(notice.tNs) / 1e9,
    ...extras,
  });
  const message: ExtrasMessage = {
    type: "extras",
    stream: notice.stream,
    seq: notice.seq,
    logTimeNs: notice.logTimeNs,
    payload,
  };
  post(message);
  return message;
}

// Native seam — the `core.Recorder.*` surface the host drives, injected so vitest
// exercises the host with a fake and never loads core.

/** Finalize result as the native promise resolves it: `truncated` when the
 *  host aborted, `failed` (with `reason`) when a write failed. */
export interface NativeFinalizeResult {
  outcome: "ok" | "truncated" | "failed";
  reason?: string;
  messageCount: bigint;
  chunkCount: number;
  bytes: number;
}

/** The `core.Recorder` subset the host drives (see core/dist/index.d.ts). */
export interface RecorderNative {
  create(opts: {
    id: string;
    filePath: string;
    chunkBytes: number;
    maxQueuedFrames: number;
    profile: string;
    library: string;
    sessionMetaName: string;
    wideCameraMetaName: string;
    finalizeMetaName: string;
    session: Record<string, string>;
    cameraMatrix?: Record<string, string>;
    rawFrameSchemaName: string;
    rawFrameSchemaData: string;
    descriptorSchemaName: string;
    descriptorSchemaData: string;
    telemetrySchemaName: string;
    telemetrySchemaData: string;
    schemaEncoding: string;
    rawFrameEncoding: string;
    descriptorEncoding: string;
    telemetryEncoding: string;
    telemetryTopic: string;
    externalTelemetry?: { topic: string; schemaName: string; schemaData: string };
  }): number;
  addStream(
    handle: number,
    name: string,
    pipeId: string,
    metadata: Record<string, string>,
    wantsExtras: boolean,
  ): void;
  removeStream(handle: number, name: string): void;
  addDataStream(handle: number, name: string): void;
  removeDataStream(handle: number, name: string): void;
  postData(handle: number, name: string, payloadJson: string): void;
  appendTelemetry(handle: number, seq: number, logTimeNs: bigint, payloadJson: string): void;
  appendExternalTelemetry?(handle: number, payloadJson: string): boolean;
  takeNotices(handle: number): FrameNotice[];
  stats(handle: number): Record<string, StreamCounters>;
  finalize(handle: number, durationSec: number): Promise<NativeFinalizeResult>;
  abort(handle: number): void;
  /** The write failure that stopped the recording, or null. */
  failure(handle: number): string | null;
  destroy(handle: number): void;
}

/** Production default: the real `core.Recorder` namespace, required lazily so
 *  importing this module (vitest, type-only consumers) never loads native core. */
function defaultNative(): RecorderNative {
  const core = requireFromHere("core") as { Recorder: RecorderNative };
  return core.Recorder;
}

// Node host — broker connects, graph row + meter, low-rate poll, lifecycle.

/** A connected pipe segment the recorder taps: its shm name + decode geometry
 *  (from the broker's `PipeHandle.spec`) + a release (disconnect) disposer. */
export interface RecorderPipeConnection {
  shmName: string;
  spec: {
    /** OPAQUE advert format string — may carry codec suffixes (e.g.
     *  "BayerRG12p/bz2" from a compression node). Copied VERBATIM into the
     *  channel metadata; the recorder never parses or interprets it. */
    pixelFormat: string;
    dtype: string;
    width: number;
    height: number;
    channels: number;
    /** Fixed per-frame size (advert). */
    bytesPerFrame: number;
    /** Advert row stride (bytes/row). Copied VERBATIM to metadata; the recorder
     *  never computes it (packed 12p / codec streams own the number). */
    stride?: number;
    /** Advert significant-bit depth. Copied VERBATIM — NOT derived from
     *  `pixelFormat` (a codec-suffixed name would defeat the registry lookup). */
    significantBits?: number;
    /** Slot size (over-provisioned). */
    maxBytes?: number;
  };
  /** Disconnect (refcount--) — parks the producer when the last consumer goes. */
  release(): void;
}

/** A multi-fovea target descriptor written to a data (non-frame) channel — the
 *  geometry + raw-frame pointers an offline reconstructor needs (imagery is
 *  never re-encoded). `frames` values are
 *  the per-stream mcap sequences the observation corresponds to. */
export interface FoveaDescriptor {
  /** Observation timestamp (ns). The container axis logTime is stamped by the
   *  brick independently; this is the trusted correlation time in the doc. */
  tNs: number;
  bbox: { x: number; y: number; width: number; height: number };
  // Pointers are NULLABLE: free-run recordings carry left/right = null (no
  // trigger-mode pair bound the exposure); an evicted/unmatched dts key is
  // likewise null rather than absent. Offline
  // readers treat null and missing identically (no frame binds).
  frames: {
    left?: number | null;
    center?: number | null;
    right?: number | null;
  };
  /** Room for provenance/extra fields without a schema change. */
  [key: string]: unknown;
}

/** Thrown when `addStream`/`addDataStream`/`postData` race a `stop()` — the
 *  container is finalizing and no new channels/messages can be admitted. */
export class RecorderFinalizedError extends Error {
  readonly code = "RECORDER_FINALIZED";
  constructor(message: string) {
    super(message);
    this.name = "RecorderFinalizedError";
  }
}

/** Injected pipe-connect seam (production: `broker.connect`; tests: a fake). */
export type RecorderConnect = (pipeId: string) => RecorderPipeConnection;

export interface RecorderNodeOptions {
  /** Graph node id — `recorder/<session>`. */
  id: string;
  /** Container path: `<path>.fcap` (extension appended unless already present)
   *  — one file per recording, no per-recording directory. */
  path: string;
  /** name → pipe. Names are the container channel names. */
  streams: Record<string, { pipeId: string }>;
  /** Connect each named pipe (refcount++ → gate → producer runs). The brick
   *  taps the producer seam directly. */
  connect: RecorderConnect;
  /** ISO session timestamp → the `fovea:session` metadata record. */
  timestamp: string;
  /** Wide camera intrinsics + distortion singleton → written ONCE at start as
   *  the `fovea:wide-camera` metadata
   *  record. Values are JSON-encoded into the MCAP string→string metadata map
   *  by the host (nested arrays/numbers survive). Omit ⇒ no record. */
  cameraMatrix?: Record<string, unknown>;
  /** Per-frame extras callback (optional). */
  onFrame?: OnRecordedFrame;
  /** Post-write identity notices, including the final native drain. Consumers
   *  reconcile these best-effort notices with the final per-stream counts. */
  onWritten?: (notice: FrameNotice) => void;
  /** A trigger already logged at cutoff may still be reading out on a camera. */
  awaitingReadout?: () => boolean;
  /** Identity of the embedded journal, stored in the session metadata. */
  visitJournal?: { schema: string; recordingId: string; runId: string };
  /** The streams `onFrame` can actually return extras for. The brick
   *  produces a per-frame notice (and the host invokes `onFrame`) ONLY for
   *  these. Omit ⇒ every stream posts notices (backward-compatible). */
  extrasStreams?: string[];
  /** A write failure stopped the recording (disk full, IO error); the brick
   *  admits nothing further. Called once, from the poll. */
  onFailed?: (reason: string) => void;
  /** A recording-start selection. The native node owns the watch lifetime. */
  externalTelemetry?: { client: InstanceTelemetryClient; topics: readonly string[] };
  /** Exposure records, written to the `motion/exposures` data channel. */
  exposures?: RecorderExposureOptions;
  /** The controller binding the rig ran under. Default: the connected
   *  controller's; null when none is known. */
  binding?: { revision: number; reassigned: number } | null;
  /** Test seam: the native recorder surface (default: `core.Recorder`). */
  native?: RecorderNative;
  /** mcap chunk threshold (default DEFAULT_CHUNK_BYTES). */
  chunkBytes?: number;
  /** Per-stream bounded pending window before drop-oldest (default 8). */
  maxQueuedFrames?: number;
  /** Stats + notices poll cadence (ms, default 250). */
  pollMs?: number;
  /** Hard ceiling on `stop()`'s finalize wait (ms, default 30_000). A
   *  wedged finalize must NEVER hang session teardown / hardware quiescence:
   *  on expiry we log, abort the native recorder (crash-shape container left
   *  on disk — the documented contract), release the pipes in order, and
   *  return truncated stats. */
  finalizeDeadlineMs?: number;
}

export interface RecorderExposureOptions {
  /** Each eye's raw frame stream. Default: the first stream named `left…` and
   *  the first named `right…`. */
  streams?: Partial<Record<Lane, string>>;
  /** The target an exposure belongs to. Default: its visit ID. */
  targetOf?(record: ExposureRecord): string | null;
  /** Default: the motion node. `calibrationById` resolves the calibration an
   *  exposure names, for the `motion/calibrations` channel. */
  source?: {
    onExposure(cb: (record: ExposureRecord) => void): () => void;
    calibrationById?(id: string): Calibration | null;
  };
}

/** Each eye's raw frame stream by name prefix. */
export function exposureStreams(names: readonly string[]): Partial<Record<Lane, string>> {
  const left = names.find(name => name.startsWith("left"));
  const right = names.find(name => name.startsWith("right"));
  return { ...(left ? { L: left } : {}), ...(right ? { R: right } : {}) };
}

export interface RecorderNodeHandle {
  readonly id: string;
  /** Absolute path of the finished container (`recording:finished` payload). */
  readonly filePath: string;
  /** Current per-stream UI stats (mirror into `recordingStreams`). */
  stats(): Record<string, RecorderStreamStats>;
  /** Connect a frame pipe and start recording it MID-RECORDING (multi-fovea
   *  churn). Legal only before `stop()` — a call racing finalize throws
   *  `RecorderFinalizedError`. Re-using a live name throws. */
  addStream(name: string, opts: { pipeId: string }): void;
  /** Stop recording a frame stream: the brick detaches its tap synchronously
   *  (queued frames still write; the MCAP channel STAYS registered), then the
   *  pipe is disconnected immediately. No-op for unknown/removed names. */
  removeStream(name: string): void;
  /** Register a data (descriptor) channel MID-RECORDING — one JSON channel per
   *  live target. Legal only before `stop()`. Re-adding a live name is a no-op. */
  addDataStream(name: string): void;
  /** Write one descriptor to a data channel (through the brick's queue, so it
   *  never blocks a frame write). Silently dropped if the channel was never
   *  added / was removed / the container is finalizing. */
  postData(name: string, message: FoveaDescriptor): void;
  /** Retire a data channel: the channel STAYS in the container; later
   *  `postData` for it is dropped. No pipe to release (data is pushed). */
  removeDataStream(name: string): void;
  /** Write the full target roster after a change to `motion/targets`. Dropped
   *  once the container is finalizing. */
  postRoster(roster: RecordedRoster): void;
  /** Finalize the container (drain: detach every tap, drain the queue
   *  snapshot, write the mcap summary/index, close), disconnect pipes, and
   *  retire the graph node. Resolves with the finalize stats. */
  stop(): Promise<FinalizeStats>;
}

const FRAME_STREAM = (pixelFormat: string, dtype: string): StreamType => ({
  kind: "frame",
  pixelFormat,
  // `dtype` came from an advertised pipe spec (a schema Dtype) — trusted narrow.
  dtype: dtype as ContainerDtype,
});

/** Advert → the brick's channel metadata map: format fields copied VERBATIM
 *  (the recorder is a format-agnostic socket — no interpretation). Shared by
 *  initial + churned streams so nothing can diverge. */
export function channelMetadata(spec: RecorderPipeConnection["spec"]): Record<string, string> {
  const shape =
    spec.channels > 1 ? [spec.height, spec.width, spec.channels] : [spec.height, spec.width];
  const stride =
    spec.stride ??
    (spec.height > 0 ? Math.floor(spec.bytesPerFrame / spec.height) : spec.bytesPerFrame);
  return {
    dtype: spec.dtype,
    shape: JSON.stringify(shape),
    width: String(spec.width),
    height: String(spec.height),
    channels: String(spec.channels),
    pixelFormat: spec.pixelFormat,
    significantBits: String(spec.significantBits ?? 0),
    stride: String(stride),
  };
}

export function recordingFilePath(path: string): string {
  return resolve(path.endsWith(FOVEA_EXTENSION) ? path : path + FOVEA_EXTENSION);
}

/**
 * Create the recorder node. Connects every named pipe, creates the native
 * recorder brick + taps, registers the `recorder/<session>` graph row (+
 * per-stream input edges) and its meter, and drives the per-frame callback
 * round-trip on a low-rate poll. `stop()` finalizes.
 */
export function createRecorderNode(options: RecorderNodeOptions): RecorderNodeHandle {
  const {
    id,
    path,
    streams,
    connect,
    timestamp,
    onFrame,
    extrasStreams,
    externalTelemetry,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    maxQueuedFrames = DEFAULT_MAX_QUEUED_FRAMES,
    pollMs = 250,
    finalizeDeadlineMs = 30_000,
  } = options;
  const native = options.native ?? defaultNative();
  const external = externalTelemetry?.topics.length ? externalTelemetry : undefined;
  if (external && !native.appendExternalTelemetry)
    throw new Error("Native recorder does not support external telemetry");
  const binding = options.binding !== undefined ? options.binding : currentBinding();
  const exposureStreamNames = options.exposures?.streams ?? exposureStreams(Object.keys(streams));
  const exposureLanes = new Set(Object.values(exposureStreamNames));
  // Default (no list): every stream posts notices.
  const wantsExtras = (name: string): boolean =>
    extrasStreams === undefined || extrasStreams.includes(name) || exposureLanes.has(name);

  const filePath = recordingFilePath(path);

  // --- connect every INITIAL named pipe (refcount++ → gate → producer runs) --
  // `connections` is keyed by stream name so churn (add/remove) can release
  // exactly the right pipe; the graph `edges` array is MUTATED in place
  // (registerGraphWiring holds the object, wiringToReports re-reads it live).
  const connections = new Map<string, RecorderPipeConnection>();
  const edges: GraphWiring["edges"] = [];
  const streamNames: string[] = [];

  const frameEdge = (pipeId: string, name: string, conn: RecorderPipeConnection) => ({
    from: pipeId,
    to: id,
    port: name,
    type: FRAME_STREAM(conn.spec.pixelFormat, conn.spec.dtype),
    lossy: false, // bounded queue — lossless up to the window, drops accounted
  });

  const releaseAllConnections = (): void => {
    for (const c of connections.values()) c.release();
    connections.clear();
  };

  const initial: Array<{ name: string; pipeId: string; conn: RecorderPipeConnection }> = [];
  try {
    for (const [name, { pipeId }] of Object.entries(streams)) {
      const conn = connect(pipeId);
      connections.set(name, conn);
      streamNames.push(name);
      edges.push(frameEdge(pipeId, name, conn));
      initial.push({ name, pipeId, conn });
    }
  } catch (err) {
    releaseAllConnections();
    throw err;
  }

  // --- create the native brick (container open + writer thread) -------------
  // JSON-encode the wide-camera singleton into the string→string metadata map
  // (nested arrays/numbers survive).
  const cameraMatrix = options.cameraMatrix
    ? Object.fromEntries(
        Object.entries(options.cameraMatrix).map(([k, v]) => [
          k,
          typeof v === "string" ? v : JSON.stringify(v),
        ]),
      )
    : undefined;

  let handle: number;
  try {
    handle = native.create({
      id,
      filePath,
      chunkBytes,
      maxQueuedFrames,
      profile: FOVEA_PROFILE,
      library: FOVEA_LIBRARY,
      sessionMetaName: SESSION_METADATA_NAME,
      wideCameraMetaName: WIDE_CAMERA_METADATA_NAME,
      finalizeMetaName: FINALIZE_METADATA_NAME,
      session: {
        timestamp, app: FOVEA_LIBRARY,
        [RECORDING_FORMAT_KEY]: RECORDING_FORMAT_VERSION,
        bindingRevision: JSON.stringify(binding?.revision ?? null),
        bindingReassigned: JSON.stringify(binding?.reassigned ?? null),
        ...(options.visitJournal ? { visitJournal: JSON.stringify(options.visitJournal) } : {}),
        ...(external ? { externalTelemetryTopics: JSON.stringify(external.topics) } : {}),
      },
      ...(cameraMatrix ? { cameraMatrix } : {}),
      rawFrameSchemaName: RAW_FRAME_SCHEMA_NAME,
      rawFrameSchemaData: RAW_FRAME_SCHEMA_DATA,
      descriptorSchemaName: DESCRIPTOR_SCHEMA_NAME,
      descriptorSchemaData: DESCRIPTOR_SCHEMA_DATA,
      telemetrySchemaName: TELEMETRY_SCHEMA_NAME,
      telemetrySchemaData: TELEMETRY_SCHEMA_DATA,
      schemaEncoding: JSON_SCHEMA_ENCODING,
      rawFrameEncoding: RAW_FRAME_MESSAGE_ENCODING,
      descriptorEncoding: DESCRIPTOR_MESSAGE_ENCODING,
      telemetryEncoding: TELEMETRY_MESSAGE_ENCODING,
      telemetryTopic: TELEMETRY_TOPIC,
      ...(external ? { externalTelemetry: {
        topic: EXTERNAL_TELEMETRY_RECORDING_TOPIC,
        schemaName: EXTERNAL_TELEMETRY_RECORDING_SCHEMA,
        schemaData: EXTERNAL_TELEMETRY_RECORDING_SCHEMA_DATA,
      } } : {}),
    });
  } catch (err) {
    // Build failure unwind: never leave a connected pipe behind a throw —
    // recording-service releases only its own acquisition,
    // the node's connects are ours to release.
    releaseAllConnections();
    throw err;
  }
  // Tap every initial stream (advert-verbatim metadata).
  try {
    for (const { name, pipeId, conn } of initial)
      native.addStream(handle, name, pipeId, channelMetadata(conn.spec), wantsExtras(name));
  } catch (err) {
    try {
      native.abort(handle);
      native.destroy(handle);
    } catch {
      /* best-effort — the throw below is the primary signal */
    }
    releaseAllConnections();
    throw err;
  }

  // --- graph row + meter (per-stream ingest + drops + written/bytes) --------
  const wiring: GraphWiring = {
    nodes: [{ id, kind: "recorder", output: null, transport: "sink" }],
    edges,
  };
  const unregisterWiring = registerGraphWiring(wiring);
  const meter = registerWorkload(id, { inputs: streamNames, outputs: ["written", "bytes"] });

  const folds = new Map<string, StreamFold>();
  let uiStats: Record<string, RecorderStreamStats> = {};
  // Data (descriptor) channel names admitted so far — the finalize/removed
  // guard for `postData` (the brick also guards; this avoids the native call).
  const dataStreams = new Set<string>();
  // Set the instant `stop()` is entered so an in-flight add/post loses the race
  // deterministically (the brick also refuses late admissions; both guard).
  let finalizing = false;

  const join = new ExposureJoin({
    streams: exposureStreamNames,
    ...(options.exposures?.targetOf ? { targetOf: options.exposures.targetOf } : {}),
    onSlip: (eye, detail) => report(id, `Exposure pairing ${eye}: ${detail}`, "warning"),
    post: record => {
      if (!exposuresClosed) native.postData(handle, EXPOSURE_TOPIC, encodeExposureRecord(record));
    },
  });
  let exposuresClosed = false;
  native.addDataStream(handle, EXPOSURE_TOPIC);
  const exposureSource = options.exposures?.source ?? motionNode();
  const calibrationsWritten = new Set<string>();
  let calibrationChannel = false;
  let rosterChannel = false;
  const writeCalibration = (calibrationId: string): void => {
    if (calibrationId === IDENTITY_CALIBRATION_ID || calibrationsWritten.has(calibrationId)) return;
    calibrationsWritten.add(calibrationId);
    const calibration = exposureSource.calibrationById?.(calibrationId);
    if (!calibration) {
      report(id, `Calibration ${calibrationId} of the exposure records is unknown`, "warning");
      return;
    }
    const recorded = recordedCalibration(calibration);
    if (!recorded) {
      report(id, `Calibration ${calibrationId} lacks the homographies recordings need`, "warning");
      return;
    }
    if (!recorded.left && !recorded.right) return;
    if (!calibrationChannel) {
      calibrationChannel = true;
      native.addDataStream(handle, CALIBRATION_TOPIC);
    }
    native.postData(handle, CALIBRATION_TOPIC, JSON.stringify(recorded));
  };
  let stopExposures: (() => void) | null = exposureSource.onExposure(record => {
    try {
      if (record.calibrationId) writeCalibration(record.calibrationId);
      join.addRecord(record, hostNowNs());
    } catch (error) {
      report(id, `Exposure record dropped: ${String(error)}`, "warning");
    }
  });

  let failure: string | null = null;
  const checkFailure = (): void => {
    if (failure !== null) return;
    failure = native.failure(handle);
    if (failure === null) return;
    report(id, `recording stopped: ${failure}`);
    options.onFailed?.(failure);
  };

  // --- the low-rate poll: stats fold + frame-notice dispatch ----------------
  const pollOnce = (): void => {
    checkFailure();
    uiStats = foldStreamStats(meter, folds, native.stats(handle));
    // Drain the brick's frame notices and, when the session callback returns
    // extras, ride them back on the telemetry channel (correlated by
    // stream+seq, co-clocked via the owning frame's logTimeNs). The frame is
    // ALREADY written natively; this never blocks it.
    const now = hostNowNs();
    for (const notice of native.takeNotices(handle)) {
      options.onWritten?.(notice);
      join.addFrame(notice, now);
      dispatchFrame(
        onFrame,
        (m) => native.appendTelemetry(handle, m.seq, m.logTimeNs, m.payload),
        notice,
      );
    }
    join.flush(now);
  };
  const pollTimer = setInterval(() => {
    try {
      pollOnce();
    } catch (e) {
      report("recorder-node", `poll failed: ${(e as Error).message}`);
    }
  }, pollMs);
  (pollTimer as { unref?: () => void }).unref?.();

  /** Release the pipe + drop the graph edge for a REMOVED frame stream. */
  function releaseStream(name: string): void {
    const conn = connections.get(name);
    if (conn) {
      connections.delete(name);
      conn.release();
    }
    const i = edges.findIndex((e) => e.to === id && e.port === name);
    if (i >= 0) edges.splice(i, 1);
  }

  const startedAt = performance.now();
  let externalDropped = 0;
  const stopExternalTelemetry = external && startRecordingTelemetry(external.client, external.topics, document => {
    try {
      if (!native.appendExternalTelemetry!(handle, JSON.stringify(document))) externalDropped++;
    } catch (error) {
      report(id, "External telemetry write failed: " + String(error), "warning");
    }
  });
  let stopped = false;
  return {
    id,
    filePath,
    stats: () => uiStats,
    addStream(name: string, opts: { pipeId: string }): void {
      if (finalizing || stopped)
        throw new RecorderFinalizedError(`addStream("${name}") after finalize`);
      if (connections.has(name))
        throw new RecorderFinalizedError(`stream "${name}" already recording`);
      const conn = connect(opts.pipeId);
      connections.set(name, conn);
      edges.push(frameEdge(opts.pipeId, name, conn));
      try {
        native.addStream(handle, name, opts.pipeId, channelMetadata(conn.spec), wantsExtras(name));
      } catch (err) {
        releaseStream(name);
        throw err;
      }
    },
    removeStream(name: string): void {
      if (!connections.has(name)) return;
      // The brick detaches the tap SYNCHRONOUSLY (queued frames still write,
      // the channel stays registered), so the pipe releases immediately.
      native.removeStream(handle, name);
      releaseStream(name);
    },
    addDataStream(name: string): void {
      if (finalizing || stopped)
        throw new RecorderFinalizedError(`addDataStream("${name}") after finalize`);
      dataStreams.add(name);
      native.addDataStream(handle, name);
    },
    postData(name: string, message: FoveaDescriptor): void {
      if (finalizing || stopped || !dataStreams.has(name)) return;
      native.postData(handle, name, JSON.stringify(message));
    },
    removeDataStream(name: string): void {
      if (!dataStreams.delete(name)) return;
      native.removeDataStream(handle, name);
    },
    postRoster(roster: RecordedRoster): void {
      if (finalizing || stopped) return;
      if (!rosterChannel) {
        rosterChannel = true;
        native.addDataStream(handle, TARGETS_TOPIC);
      }
      native.postData(handle, TARGETS_TOPIC, JSON.stringify(roster));
    },
    async stop(): Promise<FinalizeStats> {
      if (stopped) return { messageCount: "0", chunkCount: 0, bytes: 0 };
      stopped = true;
      finalizing = true;
      clearInterval(pollTimer);
      if (stopExternalTelemetry) {
        await Promise.race([stopExternalTelemetry(), delay(TELEMETRY_DRAIN_MS)]);
        if (externalDropped) report(id, "Dropped " + externalDropped + " external telemetry documents", "warning");
      }
      const durationSec = (performance.now() - startedAt) / 1000;
      // The deadline/failure sentinel carries `truncated: true` so the recording
      // service can surface it instead of publishing a clean stop.
      const truncated: FinalizeStats = {
        messageCount: "0",
        chunkCount: 0,
        bytes: 0,
        truncated: true,
      };
      // Native finalize detaches the camera taps. Poll in-flight readouts
      // here while the writer can still admit their frames and extras.
      try {
        pollOnce();
        const deadline = performance.now() + 100;
        while (options.awaitingReadout?.() && performance.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 1));
          pollOnce();
        }
      } catch {
        /* stats/notices are best-effort on the way down */
      }
      stopExposures?.();
      stopExposures = null;
      try {
        join.flush(hostNowNs(), true);
      } catch (error) {
        report(id, `Exposure records lost at stop: ${String(error)}`, "warning");
      }
      exposuresClosed = true;
      // Finalize with the hard deadline: a wedged writer must NEVER hang
      // teardown / hardware quiescence. On expiry: abort (crash-shape
      // container left on disk — the documented contract) and return truncated.
      let settled = false;
      const finalizePromise: Promise<FinalizeStats | null> = native
        .finalize(handle, durationSec)
        .then((s): FinalizeStats => {
          if (s.outcome === "failed" && failure === null)
            report(id, `recording stopped: ${s.reason ?? "write failed"}`);
          return {
            messageCount: String(s.messageCount),
            chunkCount: s.chunkCount,
            bytes: s.bytes,
            ...(s.outcome === "ok" ? {} : { truncated: true }),
          };
        })
        .catch((e) => {
          report("recorder-node", `finalize failed: ${(e as Error).message}`);
          return null;
        })
        .finally(() => {
          settled = true;
        });
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<null>((res) => {
        deadlineTimer = setTimeout(() => res(null), finalizeDeadlineMs);
        (deadlineTimer as { unref?: () => void }).unref?.();
      });
      let stats = await Promise.race([finalizePromise, deadline]);
      if (stats === null) {
        // Deadline expiry (or a finalize failure): abort unblocks the native
        // finalize waiter. A writer wedged in a syscall keeps its handle.
        report(
          "recorder-node",
          `finalize exceeded ${finalizeDeadlineMs}ms or failed — aborting; ` +
            `truncated container left on disk`,
        );
        try {
          native.abort(handle);
        } catch {
          /* already gone */
        }
        await Promise.race([finalizePromise, delay(1_000)]);
        stats = truncated;
      }
      if (deadlineTimer) clearTimeout(deadlineTimer);
      // Final stats fold AFTER the drain completed so `stats()` reflects every
      // frame the finalize drain wrote.
      try {
        uiStats = foldStreamStats(meter, folds, native.stats(handle));
        // Extras are sealed at finalize. These last identities may still be
        // used by a separate sidecar until the native handle is destroyed.
        if (options.onWritten && !stats.truncated)
          for (const notice of native.takeNotices(handle)) options.onWritten(notice);
      } catch (error) {
        if (options.onWritten) {
          report(id, `Failed to drain frame identities: ${String(error)}`);
          uiStats = {};
        }
      }
      if (settled) {
        try {
          native.destroy(handle);
        } catch (e) {
          report("recorder-node", `destroy failed: ${(e as Error).message}`);
        }
      } else {
        report(id, "recorder writer is wedged; its native handle is left open");
      }
      // Disconnect every pipe still connected AFTER the brick stopped tapping.
      releaseAllConnections();
      meter.dispose();
      unregisterWiring();
      return stats;
    },
  };
}
