import { Recorder } from "core";

/** A recorder with placeholder container schemas. */
export const recording = (id: string, filePath: string, more: Partial<Parameters<typeof Recorder.create>[0]> = {}): number =>
  Recorder.create({
    id, filePath, chunkBytes: 1 << 20, maxQueuedFrames: 8, profile: "fovea", library: "test",
    sessionMetaName: "fovea:session", wideCameraMetaName: "fovea:wide-camera", finalizeMetaName: "fovea:finalize",
    session: {},
    rawFrameSchemaName: "raw", rawFrameSchemaData: "{}", descriptorSchemaName: "descriptor", descriptorSchemaData: "{}",
    telemetrySchemaName: "telemetry", telemetrySchemaData: "{}", schemaEncoding: "jsonschema",
    rawFrameEncoding: "x-fovea-raw", descriptorEncoding: "json", telemetryEncoding: "json", telemetryTopic: "telemetry", ...more,
  });
