// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import type { SessionConnectors } from "@lib/connector/types";
import { closeSync, lstatSync, openSync, unlinkSync } from "node:fs";
import type { ExposureRecord } from "core/Motion";
import {
  createRecorderNode,
  recordingFilePath,
  type RecorderConnect,
  type RecorderNodeHandle,
  type RecorderNodeOptions,
  type RecorderStreamStats,
} from "@orchestrator/recorder-node";
import { createRecordingService } from "@orchestrator/recording-service";
import type { RecordedRoster } from "../../../docs/schema/fovea";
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
  connectors(): SessionConnectors;
  /** The leased L/C/R cameras, or null when the session isn't active. */
  cameras(): Record<"L" | "C" | "R", RecordingCamera> | null;
  /** Wide camera singleton metadata — intrinsics/distortion from the
   *  calibration triple; null on an uncalibrated rig (record omitted). */
  wideCamera(): Record<string, unknown> | null;
  /** The target an exposure record belongs to. */
  targetOf(record: ExposureRecord): string | null;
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
  /** Record the roster as it stands now. */
  roster(snapshot: RecordedRoster): void;
}

export function createMultiFoveaRecording(
  deps: MultiFoveaRecordingDeps,
): MultiFoveaRecordingController {
  let method: RecordCompression = "none";
  const readMethod = deps.readMethod ?? readRecordCompression;
  let node: RecorderNodeHandle | null = null;
  let latest: RecordedRoster | null = null;

  const service = createRecordingService({
    connectors: deps.connectors,
    id: "recorder/multi-fovea",
    createNode(options) {
      const container = recordingFilePath(options.path);
      if (lstatSync(container, { throwIfNoEntry: false })) throw new Error(`Recording already exists: ${container}`);
      // Native open truncates. Claim the name exclusively before handing it over.
      closeSync(openSync(container, "wx", 0o600));
      try {
        return (deps.createNode ?? createRecorderNode)(options);
      } catch (error) {
        unlinkSync(container);
        throw error;
      }
    },
    onStarted(started) {
      node = started;
      if (latest) started.postRoster(latest);
    },
    onStopped() {
      node = null;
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
          exposures: { targetOf: deps.targetOf },
        },
        release,
      };
    },
  });

  return {
    get active() {
      return service.active;
    },

    start: path => service.start(path),
    stop: () => service.stop(),
    roster(snapshot) {
      latest = snapshot;
      node?.postRoster(snapshot);
    },
  };
}
