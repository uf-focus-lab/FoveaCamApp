// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Server-side recording — thin config over the shared
// `@orchestrator/recording-service`: the L/C/R fovea streams (full-bit-depth
// `camera/<serial>/raw` pipes). The recorder node writes the motion exposure
// records of the fovea streams itself. Behavior spec:
// docs/spec/application/manual-control.md §capture.

import type { SessionConnectors } from "@lib/connector/types";
import {
  type RecorderConnect,
  type RecorderStreamStats,
} from "@orchestrator/recorder-node";
import {
  createRecordingService,
  type RecordingAcquisition,
} from "@orchestrator/recording-service";
import {
  rawPipeSpec,
  DEFAULT_RAW_RING_DEPTH,
  type RawPipeRegistry,
  type RawPipeAcquisition,
} from "@orchestrator/raw-pipe";
import type { CalibratedTriple } from "@orchestrator/calibration";

export interface RecordingDeps {
  connectors(): SessionConnectors;
  getTriple(): CalibratedTriple | null;
  /** Refcounted registry for the full-bit-depth `camera/<serial>/raw` pipes
   *  (ONE advertise per id ever; native producer). Injected from index.ts. */
  rawPipes: RawPipeRegistry;
  /** Connect a pipe for the recorder node (refcount++ → gate → producer
   *  runs); the node releases it on stop. Injected from the session (broker). */
  connect: RecorderConnect;
  /** Notify main a recording finished so the viewer auto-opens it. Injected
   *  (production: `process.parentPort` post). */
  finished(foveaPath: string): void;
  telemetry(patch: {
    recording_active?: boolean;
    recordingStreams?: Record<string, RecorderStreamStats>;
  }): void;
}

export interface RecordingController {
  /** True while a recording is running (drain-refusal probe — the
   *  multi-window switch path must not force-drain mid-recording). */
  readonly active: boolean;
  start(path: string): Promise<boolean>;
  stop(): Promise<boolean>;
}

export function createRecording(deps: RecordingDeps): RecordingController {
  // Thin config over the shared facility (spec §capture): the L/C/R streams;
  // the facility owns start/stop/poll/telemetry.
  const service = createRecordingService({
    connectors: deps.connectors,
    id: "recorder/manual-control",
    ready: () => deps.getTriple() !== null,
    telemetry: deps.telemetry,
    finished: deps.finished,
    acquire(): RecordingAcquisition {
      const triple = deps.getTriple()!; // `ready()` guaranteed non-null
      const { L, C, R } = triple.leases;

      // Refcounted acquire (spec §capture): advertise+attach the raw producers
      // ONCE, shared with any concurrent acquirer instead of clobbering.
      const rawFor = (camera: {
        serial: string;
        pixel_format: string;
        getFeatureInt(n: string): number;
      }): RawPipeAcquisition => {
        const pipeId = `camera/${camera.serial}/raw`;
        return deps.rawPipes.acquire({
          kind: "raw",
          camera,
          pipeId,
          spec: rawPipeSpec(camera, pipeId, DEFAULT_RAW_RING_DEPTH),
        });
      };
      const acquisitions = [rawFor(L.camera), rawFor(C.camera), rawFor(R.camera)];

      const streams = {
        "left-fovea": { pipeId: acquisitions[0]!.pipeId },
        center: { pipeId: acquisitions[1]!.pipeId },
        "right-fovea": { pipeId: acquisitions[2]!.pipeId },
      };

      return {
        nodeOptions: {
          streams,
          connect: deps.connect,
        },
        release: () => {
          for (const a of [...acquisitions].reverse()) a.release();
        },
      };
    },
  });

  return {
    get active() {
      return service.active;
    },
    start: (path) => service.start(path),
    stop: () => service.stop(),
  };
}
