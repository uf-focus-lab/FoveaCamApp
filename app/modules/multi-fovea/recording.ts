// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import type { SessionConnectors } from "@lib/connector/types";
import { closeSync, lstatSync, openSync, unlinkSync } from "node:fs";
import {
  createRecorderNode,
  recordingFilePath,
  type RecorderNodeHandle,
  type RecorderNodeOptions,
  type RecorderStreamStats,
} from "@orchestrator/recorder-node";
import { createRecordingService } from "@orchestrator/recording-service";
import type { RecordedRoster } from "../../../docs/schema/fovea";
import { applyGraph } from "@orchestrator/graph";
import { recordedNodes } from "@orchestrator/graph-nodes";
import type { ServerSession } from "@orchestrator/runtime";
import type { RawGeometrySource } from "@orchestrator/pipe-spec";
import {
  readRecordCompression,
  type RecordCompression,
} from "@orchestrator/record-compression";

export type RecordedStream = "left" | "center" | "right";

/** Per-stream compression switches (default all off) — ENABLES of the app-level
 *  `record_compression` method (spec §recording). */
export type CompressConfig = Record<RecordedStream, boolean>;

export interface MultiFoveaRecordingDeps {
  connectors(): SessionConnectors;
  /** The session's `followState`. */
  settings: ServerSession<any>["followState"];
  /** The leased L/C/R cameras, or null when the session isn't active. */
  cameras(): Record<"L" | "C" | "R", RawGeometrySource> | null;
  /** Wide camera singleton metadata — intrinsics/distortion from the
   *  calibration triple; null on an uncalibrated rig (record omitted). */
  wideCamera(): Record<string, unknown> | null;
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
  /** The target of a visit's exposures, before the visit is sent. */
  nameVisit(visitId: number, target: string): void;
  /** Record the roster as it stands now. */
  roster(snapshot: RecordedRoster): void;
}

/** Visits a new recording can still name. */
const MAX_VISITS = 1024;

export function createMultiFoveaRecording(
  deps: MultiFoveaRecordingDeps,
): MultiFoveaRecordingController {
  let method: RecordCompression = "none";
  const readMethod = deps.readMethod ?? readRecordCompression;
  let node: RecorderNodeHandle | null = null;
  let latest: RecordedRoster | null = null;
  const visits = new Map<number, string>();

  const service = createRecordingService({
    connectors: deps.connectors,
    settings: deps.settings,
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
      const { L, C, R } = deps.cameras()!; // `ready()` guaranteed non-null
      const compress = deps.compressStreams();
      // The packed wire bytes as they came, compressed where the user asked for it.
      const { nodes, streams } = recordedNodes({ left: L, center: C, right: R },
        (name) => method === "zlib" && compress[name as RecordedStream], "raw12p");
      const owner = "recorder/multi-fovea/streams";
      applyGraph(owner, { nodes });

      return {
        nodeOptions: {
          streams,
          // The three full-resolution streams can briefly outpace the writer.
          maxQueuedFrames: 32,
          // Wide camera singleton metadata (omitted uncalibrated; spec §recording).
          cameraMatrix: deps.wideCamera() ?? undefined,
          exposures: { visits },
        },
        release: () => void applyGraph(owner, {}),
      };
    },
  });

  return {
    get active() {
      return service.active;
    },

    start: path => service.start(path),
    stop: () => service.stop(),
    nameVisit(visitId, target) {
      visits.delete(visitId);
      visits.set(visitId, target);
      if (visits.size > MAX_VISITS) visits.delete(visits.keys().next().value!);
      node?.nameVisit(visitId, target);
    },
    roster(snapshot) {
      latest = snapshot;
      node?.postRoster(snapshot);
    },
  };
}
