// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { McapIndexedReader } from "@mcap/core";
import { parseDecodeProps, splitCodecs, stripRowPadding, unpack12p } from "@lib/fcap-raw";
import { pixelFormatSpec } from "../../../docs/schema/pixel-formats";
import { EXPOSURE_TOPIC } from "../../../docs/schema/fovea";
import { parseExposureRecord } from "@src/viewer/motion-reader";
import { D_PER_VOLT } from "@src/viewer/recorded-calibration";
import type { MotionExposureRecord } from "@src/viewer/motion-record";
import type { DynamicsFrame, DynamicsRaster, DynamicsSource } from "./types";

const EYE = { left: "L", right: "R" } as const;
/** Command samples per exposure, from a mirror lag before opening to closing. */
const STEP_NS = 50_000n;

/** Commanded volts over the exposure, timed from the strobe's rise. */
function command(record: MotionExposureRecord, riseNs: bigint) {
  const out: DynamicsFrame["command"] = [];
  for (const s of record.segments) {
    for (let t = 0n; t < BigInt(Math.round(s.durationNs)); t += STEP_NS) {
      const u = Number(t) / s.durationNs, v = 1 - u;
      const at = (k: "x" | "y") => (v * v * v * s.p0[k] + 3 * v * v * u * s.p1[k] + 3 * v * u * u * s.p2[k] + u * u * u * s.p3[k])
        / D_PER_VOLT;
      out.push({ us: Number(s.startNs + t - riseNs) / 1000, x: at("x"), y: at("y") });
    }
  }
  return out;
}

async function indexedFrames(reader: McapIndexedReader) {
  const frames: { frame: DynamicsFrame; stream: string; time: bigint }[] = [];
  const topic = [...reader.channelsById.values()].find(c => c.topic === EXPOSURE_TOPIC);
  if (!topic) throw new Error("Open a recording with motion exposure records.");
  for await (const msg of reader.readMessages({ topics: [EXPOSURE_TOPIC], validateCrcs: true })) {
    const record = parseExposureRecord(msg.data);
    const { riseNs, fallNs } = record?.strobe ?? {};
    if (!record || record.status !== "Ok" || record.sequence < 0 || riseNs == null || fallNs == null || fallNs <= riseNs) continue;
    frames.push({ stream: record.stream, time: record.logTime, frame: {
      eye: EYE[record.stream], exposureId: record.exposureId, frameSeq: record.sequence,
      targetId: record.targetId ?? "", durationUs: Number(fallNs - riseNs) / 1000,
      strobe: { riseUs: Number(riseNs) / 1000, fallUs: Number(fallNs) / 1000 },
      command: command(record, riseNs),
    } });
  }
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
