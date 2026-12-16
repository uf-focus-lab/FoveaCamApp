// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { deflateSync } from "node:zlib";
import { McapWriter } from "@mcap/core";
import { expect, it } from "vitest";
import { readDynamicsRecording, sensorRaster } from "@modules/calibrate-dynamics/recording";

it("opens a mid-visit recording using the measured exposure edge and matched channel sequence", async () => {
  const chunks: ArrayBuffer[] = [];
  const writer = new McapWriter({ writable: {
    async write(data) { chunks.push(data.slice().buffer); },
    position: () => BigInt(chunks.reduce((n, b) => n + b.byteLength, 0)),
  } });
  await writer.start({ profile: "", library: "test" });
  const identity = { schema: "fovea.visits/v1", runId: "run", recordingId: "clip" };
  await writer.addMetadata({ name: "fovea:session", metadata: new Map([["visitJournal", JSON.stringify(identity)]]) });
  const channelId = await writer.registerChannel({
    topic: "right", schemaId: 0, messageEncoding: "x-fovea-raw",
    metadata: new Map(Object.entries({
      pixelFormat: "BayerRG12p/zlib", dtype: "U8", significantBits: "12", shape: "[2,2]", stride: "4",
    })),
  });
  const data = deflateSync(Uint8Array.of(0x23, 0xc1, 0xab, 0, 0xff, 0x0f, 0, 0));
  await writer.addMessage({ channelId, sequence: 5, logTime: 1000n, publishTime: 900n, data });
  const marker = { run: 3, visit: 7, marker: 1 };
  const plan = { kind: "planned", pass: 3, visit: 7, target: { id: "A", revision: 2 },
    schedule: { startUs: 500, waveformUs: 1000, periodUs: 2000, markers: [{ sweep: "rise" }, { sweep: "fall" }] }, motion: { samples: [
      { tOffsetUs: 0, right: { x: 1, y: 2 } }, { tOffsetUs: 3000, right: { x: 4, y: 5 } },
    ] } };
  const journal = [
    { kind: "checkpoint", ...identity, source: "rolling", rolling: { run: 3 }, recentPlans: [plan],
      recentEvents: [{ kind: "started", run: 3, visit: 7, status: 0, atUs: 508 },
        { kind: "marker", ...marker, status: 0, triggerUs: 1500, triggerEndUs: 2500,
        edges: { R: { riseUs: 1517, fallUs: 2521 } } }] },
    { kind: "association", ...marker, eye: "L", stream: "left", frameSeq: null, logTimeNs: null },
    { kind: "association", ...marker, eye: "R", stream: "right", targetId: "A", revision: 2, frameSeq: 5, logTimeNs: "1000" },
    { kind: "end", status: "complete", execution: "unconfirmed", droppedEvents: 0 },
  ];
  await writer.addAttachment({ name: "visits.jsonl", mediaType: "application/x-ndjson", logTime: 1000n, createTime: 1000n,
    data: new TextEncoder().encode(journal.map(r => JSON.stringify(r)).join("\n") + "\n") });
  await writer.end();
  const source = await readDynamicsRecording(new File(chunks, "visit.fcap"));
  expect(source.frames).toMatchObject([{
    run: 3, visit: 7, marker: 1, sweep: "fall", frameSeq: 5, eye: "R", durationUs: 1004, strobeDelayUs: 17, endDelayUs: 21,
    timeline: { plannedStartUs: 500, startedUs: 508, waveformUs: 1000, periodUs: 2000, riseUs: 1517, fallUs: 2521 },
    command: [{ us: -1017, x: 1, y: 2 }, { us: 1983, x: 4, y: 5 }],
  }]);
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
