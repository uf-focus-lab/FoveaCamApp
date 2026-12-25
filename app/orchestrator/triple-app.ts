// Shared activation pieces of the L/C/R apps: leasing the triple, and capture
// plus recording over its raw streams. Teardown order lives here once.
// spec: docs/spec/orchestration/orchestrator-runtime.md#resource-session

import { postToMain } from "./main-link.js";
import type { ServerSession } from "@orchestrator/runtime";
import type { ResourceScope } from "@orchestrator/resource-session";
import { acquireTriple, type CalibratedTriple } from "@orchestrator/calibration";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { publishSerials, releaseLeases } from "@orchestrator/session-resources";
import { createRawRecording } from "@orchestrator/raw-recording";
import { createCaptureHelper, rawTripleShot, type CaptureHelper } from "@orchestrator/capture-helper";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import type { PreviewCapture } from "@lib/capture-preview";
import type { Contract } from "@lib/orchestrator/protocol";
import { nodeId } from "@lib/orchestrator/graph-contract";

export type TripleSeams = {
  broker: PipeBroker;
  rawPipes: RawPipeRegistry;
  compress?: CompressPipeSeam;
};

export class ScopeCancelled extends Error {
  constructor() {
    super("activation superseded");
  }
}

/** Awaits `pending`, then throws {@link ScopeCancelled} if the activation was
 *  superseded meanwhile; the resource session drains and stays quiet. */
export async function wait<T>(scope: ResourceScope, pending: Promise<T>): Promise<T> {
  const value = await pending;
  if (scope.cancelled) throw new ScopeCancelled();
  return value;
}

/** Leases the calibrated triple for this activation, labels its cameras by role
 *  and publishes their serials. Null when no triple is available. */
export async function openTriple<C extends Contract>(
  scope: ResourceScope,
  s: ServerSession<C>,
): Promise<CalibratedTriple | null> {
  const triple = await scope.use(() => acquireTriple(s, scope.signal), releaseLeases);
  if (!triple) return null;
  const { L, C, R } = triple.leases;
  scope.defer(
    registerGraphWiring({
      roles: { [L.camera.serial]: "L", [C.camera.serial]: "C", [R.camera.serial]: "R" },
      nodes: [],
      edges: [],
    }),
  );
  publishSerials(triple.leases, scope, s);
  return triple;
}

type Recorder = {
  readonly active: boolean;
  start(path: string): Promise<boolean>;
  stop(): Promise<unknown>;
};

/** The capture and recording commands of every camera app. `helper` is null while
 *  the app has no cameras. */
export function captureRecordCommands(helper: () => CaptureHelper | null, recording: Recorder) {
  function ready(): CaptureHelper {
    const capture = helper();
    if (!capture) throw new Error("Capture not ready");
    return capture;
  }
  return {
    async quickCapture({ path, preview }: { path: string; preview?: PreviewCapture }) {
      return ready().quickCapture(path, preview);
    },
    async captureShot({ tag }: { tag?: number }) {
      await ready().captureShot(tag);
    },
    async getCapturePreview({ resource, index }: { resource: string; index?: number }) {
      return helper()?.getPreview(resource, index) ?? null;
    },
    async saveCapture({ path, format }: { path: string; format: string }) {
      await helper()?.save(path, format);
    },
    async discardCapture() {
      await helper()?.discard();
    },
    /** Refused while a capture shot holds the shared raw pipes. */
    async startRecording({ path }: { path: string }) {
      if (helper()?.capturing) return false;
      return recording.start(path);
    },
    async stopRecording() {
      await recording.stop();
    },
  };
}

/** Why the app must not be drained now, or null. */
export function captureRecordBusy(helper: CaptureHelper | null, recording: Recorder): string | null {
  if (helper?.capturing) return "capture in progress";
  if (recording.active) return "recording in progress";
  return null;
}

/** Raw-stack capture and raw L/C/R recording for one app. Create it with the
 *  session, spread `commands` into the session's commands, and `attach` it right
 *  after `openTriple` so both stop before the leases are released. */
export function captureAndRecord<C extends Contract>(
  app: string,
  s: ServerSession<C>,
  seams: TripleSeams,
  note: string,
) {
  const telemetry = (patch: Record<string, unknown>) =>
    (s as unknown as { telemetry(patch: Record<string, unknown>): void }).telemetry(patch);
  let triple: CalibratedTriple | null = null;
  let center: { shmName: string; maxBytes: number; channels: number } | null = null;
  let capture: CaptureHelper | null = null;

  const recording = createRawRecording({
    connectors: () => s.connectors,
    id: `recorder/${app}`,
    broker: seams.broker,
    rawPipes: seams.rawPipes,
    compress: seams.compress,
    streams: () =>
      triple
        ? { "left-fovea": triple.leases.L.camera, center: triple.leases.C.camera, "right-fovea": triple.leases.R.camera }
        : null,
    finished: (foveaPath) =>
      postToMain({ type: "recording:finished", path: foveaPath }),
    telemetry,
  });

  function attach(scope: ResourceScope, leased: CalibratedTriple): void {
    triple = leased;
    scope.defer(async () => {
      await recording.stop();
      triple = null;
    });
    const { L, C, R } = leased.leases;
    const centerId = nodeId.convert(C.camera.serial);
    const pipe = seams.broker.connect(centerId);
    scope.defer(() => {
      center = null;
      void seams.broker.disconnect(centerId);
    });
    center = {
      shmName: pipe.shmName,
      maxBytes: pipe.spec.maxBytes ?? pipe.spec.bytesPerFrame,
      channels: pipe.spec.channels,
    };
    const helper = createCaptureHelper({
      connectors: () => s.connectors,
      id: nodeId.win(app, "capture"),
      broker: seams.broker,
      rawPipes: seams.rawPipes,
      graphInputs: { left: `camera/${L.camera.serial}/raw`, right: `camera/${R.camera.serial}/raw`, center: centerId },
      cameras: () => (triple ? { left: triple.leases.L.camera, right: triple.leases.R.camera } : null),
      centerPipe: () => center,
      snapshot: (reset, indexed) => (triple ? rawTripleShot({ reset, indexed, stackCount: 5, note }) : null),
      recordingActive: () => recording.active,
      telemetry,
    });
    helper.build();
    capture = helper;
    scope.defer(async () => {
      capture = null;
      await helper.activeCapture;
      await helper.stop();
    });
  }

  return {
    attach,
    commands: captureRecordCommands(() => capture, recording),
    busy: () => captureRecordBusy(capture, recording),
  };
}
