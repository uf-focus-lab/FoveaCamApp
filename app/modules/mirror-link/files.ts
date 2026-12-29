// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What MirrorLink writes: captures, recordings and frozen decoder frames, by hand or for
// an accessory. spec: docs/spec/application/mirror-link.md#capture

import { ConnectorError } from "@lib/connector/types";
import { EYES, type Eye } from "@lib/eyes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { captureAccessories } from "@orchestrator/accessories";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createCaptureHelper, type CaptureHelper, type SavedShot, type SaveShotOptions } from "@orchestrator/capture-helper";
import { postToMain } from "@orchestrator/main-link";
import { createRawRecording } from "@orchestrator/raw-recording";
import type { ResourceScope } from "@orchestrator/resource-session";
import type { ServerSession, SessionDefinition } from "@orchestrator/runtime";
import { connectorSaveDirectory } from "@orchestrator/save-directory";
import { hostNowNs } from "@orchestrator/time-align";
import { captureRecordBusy, captureRecordCommands } from "@orchestrator/triple-app";
import type { CheckerCollectionSource, createCheckerCollections } from "./checker-collections";
import type { mirrorLink } from "./contract";
import type { Decoders } from "./decoders";
import { saveFrozenFrame } from "./frozen-frame";
import { widePipe } from "./graph";
import type { IdleRecord } from "./idle-record";
import type { createRecordContext } from "./record-context";
import type { ScanRun } from "./scan-run";

type OwnCommand = "inspectDecoder" | "getDecoderInspection" | "saveDecoderInspection" | "annotate" | "stagePreviewCapture";

export interface FilesDeps {
  s: Pick<ServerSession<typeof mirrorLink>, "telemetry" | "connectors" | "followState">;
  triple(): CalibratedTriple | null;
  scan: Pick<ScanRun, "allowed" | "followInForce">;
  idle: Pick<IdleRecord, "follow">;
  decoders: Pick<Decoders, "decoderKind" | "inspections" | "inspectionIds">;
  checkerCollections: Pick<ReturnType<typeof createCheckerCollections>, "collect" | "cancelActive">;
  context: ReturnType<typeof createRecordContext>;
}

export function createFiles({ s, triple, scan, idle, decoders, checkerCollections, context }: FilesDeps) {
  const { inspections, inspectionIds } = decoders;
  let capture: CaptureHelper | null = null;

  const recording = createRawRecording({
    connectors: () => s.connectors,
    settings: (tell) => {
      const ends = [s.followState(tell), scan.followInForce(tell), idle.follow(tell)];
      return () => { for (const end of ends) end(); };
    },
    id: "recorder/mirror-link",
    streams: () => {
      const leases = triple()?.leases;
      return leases ? { "left-fovea": leases.L.camera, center: leases.C.camera, "right-fovea": leases.R.camera } : null;
    },
    finished: (path) => postToMain({ type: "recording:finished", path }),
    telemetry: (patch) => s.telemetry(patch),
  });

  /** Closing waits for the capture under way, then for the recording. */
  function attach(scope: ResourceScope, t: CalibratedTriple): void {
    const helper = createCaptureHelper({
      connectors: () => s.connectors,
      id: nodeId.win("mirror-link", "capture"),
      graphInputs: { center: widePipe(t) },
      cameras: () => {
        const leases = triple()?.leases;
        return leases ? { left: leases.L.camera, right: leases.R.camera } : null;
      },
      snapshot: (reset, indexed) => triple() ? context.captureSnapshot(reset, indexed) : null,
      recordingActive: () => recording.active,
      png16: () => EYES.some(side => decoders.decoderKind(side) === "checker"),
      attachments: signal => checkerCollections.collect(
        EYES.map(context.checkerCollectionSource).filter((source): source is CheckerCollectionSource => !!source), signal),
      telemetry: (patch) => s.telemetry(patch),
    });
    helper.build();
    capture = helper;
    scope.defer(async () => void (await recording.stop()));
    scope.defer(async () => {
      capture = null;
      try {
        await helper.activeCapture;
      } finally {
        try { await helper.stop(); }
        finally { await checkerCollections.cancelActive(); }
      }
    });
  }

  function ready(): CaptureHelper {
    if (!capture) throw new Error("Capture not ready");
    return capture;
  }

  const nextAccessoryCapture = connectorSaveDirectory("mirror-link");

  const own: Pick<SessionDefinition<typeof mirrorLink>["commands"], OwnCommand> = {
    async inspectDecoder({ requests }) {
      if (!scan.allowed) return {};
      const frozen = EYES.flatMap(side => {
        const request = requests[side];
        return request ? [[side, context.freezeInspection(side, request)] as const] : [];
      });
      if (!frozen.length) return {};
      const accessories = captureAccessories(s.connectors, "inspection");
      const result: Partial<Record<Eye, number>> = {};
      for (const [side, frame] of frozen) {
        inspections[side] = { frame, accessories };
        result[side] = inspectionIds[side] = frame.id;
      }
      s.telemetry({ decoder_inspection: { ...inspectionIds } });
      return result;
    },
    async getDecoderInspection({ side, id }) {
      if (!EYES.includes(side)) return null;
      const frame = inspections[side]?.frame;
      return frame?.id === id ? frame : null;
    },
    async saveDecoderInspection({ side, id, path, selectedCell }) {
      const frozen = EYES.includes(side) ? inspections[side] : undefined;
      if (frozen?.frame.id !== id) throw new Error("The frozen frame changed while the save dialog was open");
      return saveFrozenFrame(side, frozen, path, selectedCell);
    },
    async annotate({ note }) {
      if (!recording.node) throw new ConnectorError("not_recording", "No recording is running.");
      recording.node.postAccessories({ kind: "note", note, at: Date.now(), atSteadyNs: hostNowNs().toString() });
    },
    async stagePreviewCapture(snapshot) {
      await ready().stagePreviewCapture(snapshot);
    },
  };

  return {
    attach,
    commands: { ...captureRecordCommands(() => capture, recording), ...own },
    /** One shot in a folder of its own, for an accessory. */
    async shoot(options: SaveShotOptions): Promise<SavedShot> {
      const helper = ready();
      return helper.saveShot(await nextAccessoryCapture(), options);
    },
    /** Lets go of the frozen frames. */
    thaw(): void {
      for (const side of EYES) {
        delete inspections[side];
        inspectionIds[side] = null;
      }
      s.telemetry({ decoder_inspection: { ...inspectionIds } });
    },
    busy: (): string | null => capture?.saving ? "capture in progress" : captureRecordBusy(capture, recording),
  };
}
