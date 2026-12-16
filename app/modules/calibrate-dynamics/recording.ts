// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { McapIndexedReader } from "@mcap/core";
import { parseDecodeProps, splitCodecs, stripRowPadding, unpack12p } from "@lib/fcap-raw";
import { pixelFormatSpec } from "../../../docs/schema/pixel-formats";
import { visitAttachments } from "../multi-fovea/visit-data";
import type { PlannedVisit } from "../multi-fovea/planner/loop";
import type { VisitEvent } from "@orchestrator/visit-controller";
import type { DynamicsFrame, DynamicsRaster, DynamicsSource } from "./types";

type Association = {
  kind: "association"; run: number; visit: number; marker: number; eye: "L" | "R";
  targetId: string; revision: number; stream: string; frameSeq: number | null; logTimeNs: string | null;
};
type JournalRow =
  | { kind: "checkpoint"; recordingId: string; source: string; schema: string; runId: string;
      rolling?: { run: number }; recentPlans: PlannedVisit[]; recentEvents: VisitEvent[] }
  | { kind: "rolling"; run: number }
  | PlannedVisit | VisitEvent | Association
  | { kind: "end"; status: string; droppedEvents: number };

async function indexedFrames(reader: McapIndexedReader) {
  let identity: { recordingId: string; runId: string } | undefined;
  for await (const meta of reader.readMetadata({ name: "fovea:session" })) {
    const journal = meta.metadata.get("visitJournal");
    if (journal) identity = JSON.parse(journal);
  }
  if (!identity) throw new Error("Open a rolling tour recording with an embedded visit journal.");
  const plans = new Map<number, PlannedVisit>();
  const starts = new Map<number, number>();
  const markers = new Map<string, VisitEvent>();
  const frames: { frame: DynamicsFrame; stream: string; time: bigint }[] = [];
  let run: number | undefined;
  let checkpoint = false, complete = false;

  function accept(row: JournalRow) {
    switch (row.kind) {
      case "checkpoint":
        if (row.schema !== "fovea.visits/v1" || row.source !== "rolling" ||
            row.recordingId !== identity?.recordingId || row.runId !== identity?.runId)
          throw new Error("A matching rolling tour journal is required.");
        checkpoint = true;
        run = row.rolling?.run;
        for (const plan of row.recentPlans) accept(plan);
        for (const event of row.recentEvents) accept(event);
        break;
      case "rolling":
        plans.clear();
        starts.clear();
        markers.clear();
        run = row.run;
        break;
      case "planned":
        plans.set(row.visit, row);
        break;
      case "started":
        if (row.run === run && !row.status) starts.set(row.visit, row.atUs);
        break;
      case "marker":
        if (row.run === run && !row.status) markers.set(row.visit + "/" + row.marker, row);
        break;
      case "association": {
        if (row.run !== run || row.frameSeq === null || row.logTimeNs === null) return;
        const plan = plans.get(row.visit);
        const marker = markers.get(row.visit + "/" + row.marker);
        const edge = marker?.edges[row.eye];
        const stream = row.eye === "L" ? "left" : "right";
        if (!plan || plan.target.id !== row.targetId || plan.target.revision !== row.revision ||
            !marker || marker.invalidReason || !edge || ![marker.triggerUs, marker.triggerEndUs, edge.riseUs, edge.fallUs].every(Number.isSafeInteger) ||
            marker.triggerEndUs <= marker.triggerUs || edge.riseUs < marker.triggerUs || edge.fallUs <= edge.riseUs || row.stream !== stream) return;
        // The controller interpolates against the scheduled epoch even when its first tick is late.
        const start = plan.schedule.startUs - edge.riseUs;
        const pulse = plan.schedule.markers[row.marker];
        if (!pulse) return;
        const frame: DynamicsFrame = {
          run: row.run, visit: row.visit, marker: row.marker,
          sweep: "sweep" in pulse && (pulse.sweep === "rise" || pulse.sweep === "fall") ? pulse.sweep : undefined,
          eye: row.eye, frameSeq: row.frameSeq, targetId: row.targetId, pass: plan.pass,
          durationUs: edge.fallUs - edge.riseUs,
          timeline: {
            plannedStartUs: plan.schedule.startUs, startedUs: starts.get(row.visit),
            waveformUs: plan.schedule.waveformUs, periodUs: plan.schedule.periodUs, axisDeg: plan.schedule.profile?.scan_axis_deg,
            triggerUs: marker.triggerUs, triggerEndUs: marker.triggerEndUs, ...edge,
          },
          strobeDelayUs: edge.riseUs - marker.triggerUs, endDelayUs: edge.fallUs - marker.triggerEndUs,
          command: plan.motion.samples.map(p => ({ us: start + p.tOffsetUs, x: p[stream].x, y: p[stream].y })),
        };
        frames.push({ frame, stream, time: BigInt(row.logTimeNs) });
        break;
      }
      case "end":
        complete = row.status === "complete" && !row.droppedEvents;
    }
  }

  const decoder = new TextDecoder();
  for await (const part of visitAttachments(reader)) {
    for (const line of decoder.decode(part).split("\n")) if (line) accept(JSON.parse(line));
  }
  if (!checkpoint || !complete) throw new Error("The visit journal is incomplete.");
  if (!frames.length) throw new Error("No fovea frames with verified exposure timing.");
  return frames;
}

export async function sensorRaster(data: Uint8Array, metadata: Record<string, string>): Promise<DynamicsRaster> {
  const { dtype, shape: [height, width], stride, channels, significantBits, pixelFormat } = parseDecodeProps(metadata);
  const { base, codecs } = splitCodecs(pixelFormat);
  const format = pixelFormatSpec(base);
  if (!format || channels !== 1 || format.channels !== 1 || (dtype !== "U8" && dtype !== "U16"))
    throw new Error("Mirror Dynamics requires a monochrome or Bayer recording.");
  for (const codec of codecs.reverse()) {
    if (codec !== "zlib") throw new Error("Unsupported frame codec " + codec);
    const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream("deflate"));
    data = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const packed = format.isPacked && dtype === "U8";
  const rowBytes = packed ? Math.ceil(width * 1.5) : width * (dtype === "U16" ? 2 : 1);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      (stride ?? rowBytes) < rowBytes || (height - 1) * (stride ?? rowBytes) + rowBytes > data.length)
    throw new Error("Incomplete or invalid sensor frame.");
  const tight = stripRowPadding(data, stride, rowBytes, height);
  let pixels: Uint16Array;
  if (packed) {
    pixels = new Uint16Array(width * height);
    for (let y = 0; y < height; ++y)
      pixels.set(unpack12p(tight.subarray(y * rowBytes), width), y * width);
  } else if (dtype === "U16") {
    pixels = new Uint16Array(tight.slice(0, rowBytes * height).buffer);
  } else {
    pixels = Uint16Array.from(tight.subarray(0, width * height));
  }
  return { pixels, width, height, max: 2 ** significantBits - 1 };
}

export async function readDynamicsRecording(file: File): Promise<DynamicsSource> {
  const reader = await McapIndexedReader.Initialize({ readable: {
    size: async () => BigInt(file.size),
    read: async (offset, length) =>
      new Uint8Array(await file.slice(Number(offset), Number(offset + length)).arrayBuffer()),
  } });
  const frames = await indexedFrames(reader);
  return {
    name: file.name,
    frames: frames.map(row => row.frame),
    async load(index) {
      const { stream, time, frame } = frames[index];
      for await (const msg of reader.readMessages({ topics: [stream], startTime: time, endTime: time, validateCrcs: true })) {
        const channel = reader.channelsById.get(msg.channelId);
        if (msg.sequence === frame.frameSeq && channel?.messageEncoding === "x-fovea-raw")
          return sensorRaster(msg.data, Object.fromEntries(channel.metadata));
      }
      throw new Error("The referenced raw frame is missing from the recording.");
    },
  };
}
