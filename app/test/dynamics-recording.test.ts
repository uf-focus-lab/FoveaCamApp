// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { deflateSync } from "node:zlib";
import { McapWriter } from "@mcap/core";
import { expect, it } from "vitest";
import { readDynamicsRecording, sensorRaster } from "@modules/calibrate-dynamics/recording";
import { encodeExposureRecord } from "@orchestrator/exposure-record";
import { EXPOSURE_TOPIC } from "../../docs/schema/fovea";

it("opens a recording by its exposure records: strobe timing, matched sequence and commanded volts", async () => {
  const chunks: ArrayBuffer[] = [];
  const writer = new McapWriter({ writable: {
    async write(data) { chunks.push(data.slice().buffer); },
    position: () => BigInt(chunks.reduce((n, b) => n + b.byteLength, 0)),
  } });
  await writer.start({ profile: "", library: "test" });
  const channelId = await writer.registerChannel({
    topic: "right", schemaId: 0, messageEncoding: "x-fovea-raw",
    metadata: new Map(Object.entries({
      pixelFormat: "BayerRG12p/zlib", dtype: "U8", significantBits: "12", shape: "[2,2]", stride: "4",
    })),
  });
  const records = await writer.registerChannel({ topic: EXPOSURE_TOPIC, schemaId: 0, messageEncoding: "json", metadata: new Map() });
  const data = deflateSync(Uint8Array.of(0x23, 0xc1, 0xab, 0, 0xff, 0x0f, 0, 0));
  await writer.addMessage({ channelId, sequence: 5, logTime: 1000n, publishTime: 900n, data });
  const dPerVolt = 65535 / 400;
  const exposure = (sequence: number, status: string) => encodeExposureRecord({
    exposureId: 7, stream: "right", logTime: 1000n, sequence, targetId: "A", status,
    triggerNs: 1_500_000n, releaseNs: 2_500_000n, strobe: { riseNs: 1_517_000n, fallNs: 2_521_000n },
    segments: [{ startNs: 500_000n, durationNs: 100_000, p0: { x: dPerVolt, y: 0 }, p1: { x: dPerVolt, y: 0 },
      p2: { x: dPerVolt, y: 0 }, p3: { x: dPerVolt, y: 0 } }],
    intended: null, calibrationId: "identity", profile: "baseline", trackUpdates: [],
  });
  await writer.addMessage({ channelId: records, sequence: 0, logTime: 1000n, publishTime: 1000n,
    data: new TextEncoder().encode(exposure(5, "Ok")) });
  await writer.addMessage({ channelId: records, sequence: 1, logTime: 1100n, publishTime: 1100n,
    data: new TextEncoder().encode(exposure(-1, "Late")) });
  await writer.end();
  const source = await readDynamicsRecording(new File(chunks, "visit.fcap"));
  expect(source.frames).toHaveLength(1);
  expect(source.frames[0]).toMatchObject({ exposureId: 7, frameSeq: 5, eye: "R", targetId: "A", durationUs: 1004,
    strobe: { riseUs: 1517, fallUs: 2521 } });
  expect(source.frames[0].command[0]).toMatchObject({ us: -1017, x: 1, y: 0 });
  const image = await source.load(0);
  expect(image.max).toBe(4095);
  expect([...image.pixels]).toEqual([0x123, 0xabc, 4095, 0]);
});

it("keeps already unpacked 12-bit containers at sensor precision", async () => {
  const image = await sensorRaster(Uint8Array.of(1, 1, 0xff, 15), {
    dtype: "U16", pixelFormat: "Mono12p", significantBits: "12", shape: "[1,2]",
  });
  expect([...image.pixels]).toEqual([257, 4095]);
});
