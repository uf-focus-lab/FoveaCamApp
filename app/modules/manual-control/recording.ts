// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Server-side recording — thin config over the shared
// `@orchestrator/recording-service`: the L/C/R fovea streams (full-bit-depth
// `camera/<serial>/raw` pipes) + the per-frame fovea `onFrame` metadata. Recording
// flows through the RECORDER NODE (its own worker thread); main only advertises,
// creates/retires, and answers per-frame metadata. Behavior spec:
// docs/spec/application/manual-control.md §capture.

import type { VoltSource } from "@orchestrator/recorder/metadata";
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
import { matToArray } from "@lib/mat";
import type { Pos } from "@lib/controller-codec";
import type { CalibratedTriple } from "@orchestrator/calibration";

export interface RecordingDeps {
  getTriple(): CalibratedTriple | null;
  volts(): { L: Pos; R: Pos };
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

/** A recorded fovea frame's metadata: the commanded voltage at frame arrival
 *  (`live-snapshot`) with its mirror angle and homography. `conv` is captured
 *  from the recording's triple at start, so it stays valid if the triple is
 *  released mid-recording. */
export function foveaFrameExtras(
  conv: CalibratedTriple["conv"],
  mirror: "L" | "R",
  volt: Pos,
) {
  const A = conv.V2A[mirror](volt);
  const H = conv.A2H[mirror](A);
  return {
    volt: { x: volt.x, y: volt.y },
    "volt.unit": "volt",
    "volt.source": "live-snapshot" satisfies VoltSource,
    angle: { x: A.x, y: A.y },
    "angle.unit": "radian",
    affine: matToArray(H),
  };
}

export interface RecordingController {
  /** True while a recording is running (drain-refusal probe — the
   *  multi-window switch path must not force-drain mid-recording). */
  readonly active: boolean;
  start(path: string): Promise<boolean>;
  stop(): Promise<boolean>;
}

/** The three recorded streams → the mirror they carry a fovea binding for
 *  (center has none). Names are the container channel names (unchanged). */
const STREAM_MIRROR: Record<string, "L" | "R" | null> = {
  "left-fovea": "L",
  center: null,
  "right-fovea": "R",
};

export function createRecording(deps: RecordingDeps): RecordingController {
  // Thin config over the shared facility (spec §capture): the L/C/R streams +
  // the fovea-binding `onFrame`; the facility owns start/stop/poll/telemetry.
  const service = createRecordingService({
    id: "recorder/manual-control",
    ready: () => deps.getTriple() !== null,
    telemetry: deps.telemetry,
    finished: deps.finished,
    acquire(): RecordingAcquisition {
      const triple = deps.getTriple()!; // `ready()` guaranteed non-null
      const { L, C, R } = triple.leases;
      const { conv } = triple;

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
          // Only the L/R foveae carry a binding — gate the per-frame
          // notice so the center channel skips the pointless main round-trip.
          extrasStreams: ["left-fovea", "right-fovea"],
          // Per NEW frame, the session injects volt/angle/homography
          // for the L/R foveae (center carries none). Never blocks the write.
          onFrame: (stream) => {
            const mirror = STREAM_MIRROR[stream];
            if (!mirror) return null;
            return foveaFrameExtras(conv, mirror, deps.volts()[mirror]);
          },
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
