// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Shared "record the app's raw camera streams" config over the recording facility: for
// apps with no per-frame fovea binding (disparity-scope + the four calibrate wizards)
// that just want the default recordable set — the full-bit-depth camera/<serial>/raw
// stream(s), advert-verbatim. Each app opts in with a cameras() accessor + finished
// notifier; reuses manual-control's raw-pipe acquire + significantBits inject.
// The container is the raw sensor stream only.
// spec: docs/spec/orchestration/capture-recording.md#raw-recording

import {
  createRecordingService,
  type RecordingService,
} from "@orchestrator/recording-service";
import type { RecordedPipe, RecorderStreamStats } from "@orchestrator/recorder-node";
import { applyGraph } from "@orchestrator/graph";
import { compressedNode, rawNodes } from "@orchestrator/graph-nodes";
import type { SessionConnectors } from "@lib/connector/types";
import type { RawGeometrySource } from "@orchestrator/raw-pipe";
import {
  readRecordCompression,
  type RecordCompression,
} from "@orchestrator/record-compression";


export interface RawRecordingDeps {
  /** Graph node id — `recorder/<session>`. */
  id: string;
  /** @deprecated Read by nothing; the calibration sessions still pass them. */
  broker?: unknown;
  /** @deprecated As `broker`. */
  rawPipes?: unknown;
  /** @deprecated As `broker`. */
  compress?: unknown;
  /** The default recordable streams (channel name → leased camera), or null when
   *  the session is not active. The map ORDER is the container channel order. */
  streams(): Record<string, RawGeometrySource> | null;
  /** Notify main a recording finished so the viewer window auto-opens it. */
  finished(foveaPath: string): void;
  /** Publish the recording telemetry patch (session `s.telemetry`). */
  telemetry(patch: {
    recording_active?: boolean;
    recordingStreams?: Record<string, RecorderStreamStats>;
  }): void;
  /** Test seam: read the configured compression method at RECORDING START
   *  (default: `readRecordCompression()` over the store-hub `["config"]` doc). */
  readMethod?: () => Promise<RecordCompression>;
  /** The accessories asked to describe themselves when a recording starts. */
  connectors(): SessionConnectors;
  /** Test seam: recorder node factory (default: the real one). */
  createNode?: RecordingServiceConfigCreateNode;
}

/** Local alias so callers need not import the facility's option type. */
type RecordingServiceConfigCreateNode = NonNullable<
  Parameters<typeof createRecordingService>[0]["createNode"]
>;

/** Build a recording controller that writes the app's raw camera streams. */
export function createRawRecording(deps: RawRecordingDeps): RecordingService {
  const readMethod = deps.readMethod ?? readRecordCompression;
  // The configured compression method, read at RECORDING START (`prepare`) so
  // `acquire` (synchronous) sees a fresh value. Applies to NEW recordings; a
  // running recording keeps the method it started with.
  let method: RecordCompression = "none";

  return createRecordingService({
    id: deps.id,
    createNode: deps.createNode,
    ready: () => deps.streams() !== null,
    telemetry: deps.telemetry,
    finished: deps.finished,
    connectors: deps.connectors,
    async prepare() {
      method = await readMethod();
    },
    acquire() {
      const { nodes, pipes } = rawNodes(deps.streams()!); // `ready()` guaranteed non-null
      const streams: Record<string, RecordedPipe> = {};
      for (const [name, raw] of Object.entries(pipes)) {
        const compressed = method === "zlib" ? compressedNode(raw) : null;
        if (compressed) nodes[compressed.spec.id] = compressed.node;
        const spec = compressed?.spec ?? raw;
        streams[name] = { pipeId: spec.id, spec };
      }
      const owner = `${deps.id}/streams`;
      applyGraph(owner, { nodes });
      return { nodeOptions: { streams }, release: () => void applyGraph(owner, {}) };
    },
  });
}
