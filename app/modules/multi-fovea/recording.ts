// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { closeSync, lstatSync, openSync } from "node:fs";
import { open, rename } from "node:fs/promises";
import { MCAP_MAGIC } from "@mcap/core";
import {
  createRecorderNode,
  recordingFilePath,
  type RecorderConnect,
  type RecorderNodeHandle,
  type RecorderNodeOptions,
  type RecorderStreamStats,
} from "@orchestrator/recorder-node";
import { createRecordingService } from "@orchestrator/recording-service";
import { report } from "@orchestrator/diagnostics";
import type { VisitJournal } from "./planner/journal";
import { embedVisitJournal } from "./visit-attachment";
import {
  raw12pPipeSpec,
  type RawPipeRegistry,
  type RawPipeAcquisition,
  type RawGeometrySource,
} from "@orchestrator/raw-pipe";
import {
  createCompressPipe,
  type CompressPipeSeam,
  type CompressHandle,
} from "@orchestrator/compress-pipe";
import {
  readRecordCompression,
  type RecordCompression,
} from "@orchestrator/record-compression";

export type RecordedStream = "left" | "center" | "right";

// A native disk error can abort the writer and still return its partial counters.
async function closedContainer(path: string, bytes: number) {
  const file = await open(path, "r");
  try {
    const magic = Buffer.from(MCAP_MAGIC);
    if (bytes < magic.length * 2 || (await file.stat()).size !== bytes) return false;
    const tail = Buffer.alloc(magic.length);
    await file.read(tail, 0, tail.length, bytes - tail.length);
    return tail.equals(magic);
  } finally {
    await file.close();
  }
}

/** Per-stream compression switches (default all off) — ENABLES of the app-level
 *  `record_compression` method (spec §recording). */
export type CompressConfig = Record<RecordedStream, boolean>;

/** One leased camera the recording taps: the geometry source (serial /
 *  pixel_format / dims) + the opaque native handle the raw12p attach needs. */
export interface RecordingCamera {
  source: RawGeometrySource;
  camera: unknown;
}

export interface MultiFoveaRecordingDeps {
  /** The leased L/C/R cameras, or null when the session isn't active. */
  cameras(): Record<"L" | "C" | "R", RecordingCamera> | null;
  /** Wide camera singleton metadata — intrinsics/distortion from the
   *  calibration triple; null on an uncalibrated rig (record omitted). */
  wideCamera(): Record<string, unknown> | null;
  journal: VisitJournal;
  journalContext?(): Record<string, unknown>;
  /** Refcounted raw-pipe registry. Injected from index.ts. */
  rawPipes: RawPipeRegistry;
  /** Plain broker connect (refcount++ → gate). Wrapped to inject each advert's
   *  JS-side `significantBits` the native PipeSpec drops. */
  connect: RecorderConnect;
  /** Compression brick seam; absent → the compress switches are ignored. */
  compress?: CompressPipeSeam;
  /** Live per-stream compression switches, read at `start` (spec §recording). */
  compressStreams(): CompressConfig;
  /** Test seam: read the app-level compression method at recording START
   *  (default `readRecordCompression()`). `"none"` gates every stream off. */
  readMethod?: () => Promise<RecordCompression>;
  /** Notify main a recording finished (auto-open viewer). */
  finished(foveaPath: string): void;
  telemetry(patch: {
    recording_active?: boolean;
    recordingStreams?: Record<string, RecorderStreamStats>;
  }): void;
  /** Test seam: the recorder node factory (default: the real one). */
  createNode?: (options: RecorderNodeOptions) => RecorderNodeHandle;
}

export interface MultiFoveaRecordingController {
  /** True while recording (drain-refusal probe, manual-control pattern). */
  readonly active: boolean;
  start(path: string): Promise<boolean>;
  stop(): Promise<boolean>;
}

export function createMultiFoveaRecording(
  deps: MultiFoveaRecordingDeps,
): MultiFoveaRecordingController {
  const { journal } = deps;
  let failedStart: Promise<void> | undefined;
  const readMethod = deps.readMethod ?? readRecordCompression;
  /** App-level compression method, read at recording START (spec §recording). */
  let method: RecordCompression = "none";

  const service = createRecordingService({
    id: "recorder/multi-fovea",
    createNode(options) {
      const create = deps.createNode ?? createRecorderNode;
      const container = recordingFilePath(options.path);
      if (lstatSync(container, { throwIfNoEntry: false })) throw new Error(`Recording already exists: ${container}`);
      const path = container + ".visits.jsonl";
      const visitJournal = journal.start(path, {
        streams: options.streams, wideCamera: options.cameraMatrix,
        ...deps.journalContext?.(),
      });
      const notices: Record<string, number> = {};
      const failed = (err: unknown) => report(options.id, `Incomplete journal ${path}: ${String(err)}`);
      let node: RecorderNodeHandle;
      let reserved = false;
      try {
        // Native open truncates. Claim the name exclusively before handing it over.
        closeSync(openSync(container, "wx", 0o600));
        reserved = true;
        node = create({
          ...options, visitJournal,
          awaitingReadout: () => journal.awaitingReadout(),
          onWritten({ stream, seq, tNs, logTimeNs }) {
            notices[stream] = (notices[stream] ?? 0) + 1;
            journal.recorded(stream, seq, tNs, logTimeNs);
          },
        });
      } catch (error) {
        const suffix = ".failed-" + visitJournal.recordingId;
        failedStart = journal.stop("failed", { error: String(error) })
          .then(async () => {
            if (reserved) await rename(container, container + suffix);
            await rename(path, path + suffix);
          })
          .catch(failed);
        throw error;
      }
      return {
        ...node,
        async stop() {
          journal.cutoff();
          let result;
          try {
            result = await node.stop();
            if (!result.truncated && !await closedContainer(node.filePath, result.bytes).catch(() => false))
              result = { ...result, truncated: true };
          } finally {
            const streams = node.stats();
            const missing = Object.fromEntries(Object.keys(options.streams).map(name =>
              [name, streams[name] ? streams[name].frames - (notices[name] ?? 0) : null]));
            const incomplete = Object.values(missing).some(n => n !== 0);
            const rawDropped = Object.fromEntries(Object.keys(options.streams).map(name =>
              [name, streams[name]?.dropped ?? null]));
            const retention = Object.values(rawDropped).some(n => n === null) ? "unknown"
              : Object.values(rawDropped).some(n => n !== null && n > 0) ? "drops-observed" : "no-recorder-drops";
            if (incomplete) failed("missing frame identities");
            if (retention === "drops-observed")
              report(options.id, `Raw recording dropped frames: ${JSON.stringify(rawDropped)}`, "warning");
            try {
              await journal.stop(!result || result.truncated || incomplete ? "failed" : "complete", {
                container: result, streams, notices, missing, rawRetention: { status: retention, dropped: rawDropped },
              });
              if (result && !result.truncated) {
                result.bytes = await embedVisitJournal(container, path);
                if (incomplete) result.truncated = true;
              }
            } catch (error) {
              failed(error);
              if (result) result.truncated = true;
            }
          }
          return result;
        },
      };
    },
    ready: () => deps.cameras() !== null,
    telemetry: deps.telemetry,
    finished: deps.finished,
    async prepare() {
      method = await readMethod();
    },
    acquire() {
      const cams = deps.cameras()!; // `ready()` guaranteed non-null

      // Refcounted raw12p acquire (spec §recording): the packed verbatim payload
      // per camera, ONE advertise per id ever — shared with any concurrent acquirer.
      const acquire = (cam: RecordingCamera): RawPipeAcquisition =>
        deps.rawPipes.acquire({
          kind: "raw12p",
          camera: cam.camera,
          pipeId: `camera/${cam.source.serial}/raw12p`,
          spec: raw12pPipeSpec(cam.source),
        });
      const order: Array<[RecordedStream, RecordingCamera]> = [
        ["left", cams.L],
        ["center", cams.C],
        ["right", cams.R],
      ];

      // Optional per-stream compression (spec §recording): route flagged streams
      // through the CompressStream brick, record the `/zlib` sibling instead.
      const compressCfg = deps.compressStreams();
      const methodOn = method === "zlib";
      const streams: Record<string, { pipeId: string }> = {};
      const significantBitsOf = new Map<string, number>();
      const compressed: CompressHandle[] = [];
      const acquisitions: RawPipeAcquisition[] = [];
      // Retire consumers before releasing the shared producers.
      const release = () => {
        for (const c of compressed.reverse()) c.retire();
        for (const a of acquisitions.reverse()) a.release();
      };
      try {
        for (const [name, cam] of order) {
          const acq = acquire(cam);
          acquisitions.push(acq);
          significantBitsOf.set(acq.pipeId, acq.spec.significantBits);
          if (methodOn && compressCfg[name] && deps.compress) {
            const handle = createCompressPipe(deps.compress, acq.spec);
            compressed.push(handle);
            significantBitsOf.set(handle.pipeId, handle.spec.significantBits);
            streams[name] = { pipeId: handle.pipeId };
          } else {
            streams[name] = { pipeId: acq.pipeId };
          }
        }
      } catch (error) {
        release();
        throw error;
      }

      // Inject the JS-side significantBits the native spec drops (raw + compressed).
      const connect: RecorderConnect = (pipeId) => {
        const conn = deps.connect(pipeId);
        const sb = significantBitsOf.get(pipeId);
        return sb === undefined
          ? conn
          : { ...conn, spec: { ...conn.spec, significantBits: sb } };
      };

      return {
        nodeOptions: {
          streams,
          connect,
          // The three full-resolution streams can briefly outpace the writer.
          maxQueuedFrames: 32,
          // Wide camera singleton metadata (omitted uncalibrated; spec §recording).
          cameraMatrix: deps.wideCamera() ?? undefined,
        },
        release,
      };
    },
  });

  return {
    get active() {
      return service.active;
    },

    async start(path) {
      try {
        return await service.start(path);
      } catch (error) {
        await failedStart;
        failedStart = undefined;
        throw error;
      }
    },
    stop: () => service.stop(),
  };
}
