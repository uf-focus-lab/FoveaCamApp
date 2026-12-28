// Shared activation pieces of the L/C/R apps: leasing the triple, and capture
// plus recording over its raw streams. Teardown order lives here once.
// spec: docs/spec/orchestration/orchestrator-runtime.md#resource-session

import { ConnectorError } from "@lib/connector/types";
import { postToMain } from "./main-link.js";
import type { ServerSession } from "@orchestrator/runtime";
import type { ResourceScope } from "@orchestrator/resource-session";
import { acquireTriple, type CalibratedTriple } from "@orchestrator/calibration";
import { drawGraph } from "@orchestrator/graph";
import { publishSerials, releaseLeases } from "@orchestrator/session-resources";
import { createRawRecording } from "@orchestrator/raw-recording";
import { createCaptureHelper, rawTripleShot, type CaptureHelper } from "@orchestrator/capture-helper";
import type { CaptureShot } from "@orchestrator/capture-node";
import type { PreviewCapture } from "@lib/capture-preview";
import type { Contract } from "@lib/orchestrator/protocol";
import { nodeId } from "@lib/orchestrator/graph-contract";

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
    drawGraph("triple", {
      labels: Object.fromEntries(([["L", L], ["C", C], ["R", R]] as const)
        .map(([role, { camera }]) => [nodeId.camera(camera.serial), role])),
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
    if (!capture) throw new ConnectorError("not_ready", "Capture not ready");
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

type Leased = Pick<CalibratedTriple, "leases" | "undistort">;
export type Snapshot = (reset: boolean, indexed: boolean) => CaptureShot | null;

/** Raw-stack capture and raw L/C/R recording for one app. Create it with the
 *  session, spread `commands` into the session's commands, and `attach` it right
 *  after `openTriple` so both stop before the leases are released. */
export function captureAndRecord<C extends Contract>(
  app: string,
  s: ServerSession<C>,
  note?: string,
  /** The center picture a capture keeps; the converted one by default. */
  center = ({ leases }: Leased): string => nodeId.convert(leases.C.camera.serial),
) {
  const telemetry = (patch: Record<string, unknown>) =>
    (s as unknown as { telemetry(patch: Record<string, unknown>): void }).telemetry(patch);
  let triple: Leased | null = null;
  let capture: CaptureHelper | null = null;

  const recording = createRawRecording({
    connectors: () => s.connectors,
    settings: (fn) => s.followState(fn),
    id: `recorder/${app}`,
    streams: () =>
      triple
        ? { "left-fovea": triple.leases.L.camera, center: triple.leases.C.camera, "right-fovea": triple.leases.R.camera }
        : null,
    finished: (foveaPath) =>
      postToMain({ type: "recording:finished", path: foveaPath }),
    telemetry,
  });

  /** `shot`: what a capture keeps; raw stacks without it, refused while it is null. */
  function attach(scope: ResourceScope, leased: Leased, shot?: Snapshot, kept: { note?: string; center?: typeof center } = {}): void {
    triple = leased;
    scope.defer(async () => {
      await recording.stop();
      triple = null;
    });
    const helper = createCaptureHelper({
      connectors: () => s.connectors,
      id: nodeId.win(app, "capture"),
      graphInputs: { center: (kept.center ?? center)(leased) },
      cameras: () => (triple ? { left: triple.leases.L.camera, right: triple.leases.R.camera } : null),
      snapshot: (reset, indexed) => !triple ? null : shot ? shot(reset, indexed) : rawTripleShot({ reset, indexed, stackCount: 5, note: kept.note ?? note }),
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
