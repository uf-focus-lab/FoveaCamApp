// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// `.fcap`/`.fovea` read layer (engine thread, core/Vue-free — moves bytes,
// decode lives in decode.ts): indexed reader + streaming crash-recovery fallback.
// spec: docs/spec/application/viewer.md#source

import { open, type FileHandle } from "node:fs/promises";
import {
  McapIndexedReader,
  Opcode,
  McapStreamReader,
  type IReadable,
  type McapTypes,
} from "@mcap/core";
import { LEGACY_RECORD_TOPICS, readLegacyRecording } from "./legacy/index.js";
import { readMotionRecording } from "./motion-reader.js";
import {
  CALIBRATION_TOPIC,
  EXPOSURE_TOPIC,
  SESSION_METADATA_NAME,
  ACCESSORIES_TOPIC,
  SETTINGS_TOPIC,
  TARGETS_TOPIC,
  WIDE_CAMERA_METADATA_NAME,
} from "../../../docs/schema/fovea.js";
import {
  RECORDING_FORMAT_KEY,
  RECORDING_FORMAT_VERSION,
  type FoveaChannel,
  type FrameExposure,
  type FrameFootprint,
  type MotionRecord,
  type RecordingContainer,
  type RecordingReader,
  type TargetTrack,
  type TrackFrame,
} from "./motion-record.js";
import type { ViewerFootprint } from "./protocol.js";

export type { FoveaChannel };

/** Channels a reader consumes whole at open; playback never replays them. */
export const RECORD_TOPICS: ReadonlySet<string> = new Set([
  EXPOSURE_TOPIC, CALIBRATION_TOPIC, TARGETS_TOPIC, ACCESSORIES_TOPIC, SETTINGS_TOPIC, ...LEGACY_RECORD_TOPICS,
]);

type ChannelTimeline = Pick<import("./protocol.js").ViewerChannelInfo, "intervals" | "frameTimesNs">;

export interface FoveaMessage {
  channelId: number;
  /** Absolute session log time. For a verified stereo sample both eyes
   *  become available at the later eye's recorded log time. */
  logTime: bigint;
  data: Uint8Array;
  /** Physical sample time for a stereo frame whose playback time is later. */
  frameTimeNs?: bigint;
  visitSample?: { at: bigint; stereo: boolean };
}

export interface FoveaSource {
  readonly channels: readonly FoveaChannel[];
  /** Absolute log-time bounds of the recovered messages (equal when the file
   *  holds < 2 messages). */
  readonly startNs: bigint;
  readonly endNs: bigint;
  /** True = opened through the footerless streaming fallback. */
  readonly truncated: boolean;
  /** True when the container carries a `fovea:wide-camera` metadata record —
   *  the recorder declared a wide camera. */
  readonly wideCameraDeclared: boolean;
  /** Exposure evidence behind the frames on target tracks (grouped opens only). */
  readonly exposures?: readonly FrameExposure[];
  /** Footprint of the latest frame at or before `tNs` (absolute) per channel
   *  topic that has footprints (grouped opens only). */
  footprintsAt?(tNs: bigint): Map<string, ViewerFootprint | null>;
  /** Messages in log-time order (file order for truncated sources — the
   *  writer emits in arrival order, so it's log-time-ordered per channel and
   *  near-ordered globally), filtered to `[startNs, endNs]` (absolute). */
  messages(opts?: {
    startNs?: bigint;
    endNs?: bigint;
    topics?: readonly string[];
  }): AsyncGenerator<FoveaMessage, void, void>;
  /** Latest message at-or-before `tNs` (absolute) per requested topic —
   *  the paused-scrub redraw query. Topics with no message ≤ tNs are absent
   *  from the result. */
  latestBefore(tNs: bigint, topics: readonly string[], signal?: AbortSignal): Promise<Map<string, FoveaMessage>>;
  /** First/last message ABSOLUTE log-time per channel topic — the timeline
   *  block spans. Channels with no message are
   *  absent. Computed once at open (cheap seeks on the indexed path; one extra
   *  scan on the truncated path — the crash-recovery edge case). */
  channelSpans(): Promise<Map<string, { startNs: bigint; endNs: bigint }>>;
  channelTimeline?(): Promise<Map<string, ChannelTimeline>>;
  /** The `fovea:wide-camera` metadata record's string→string map (intrinsics +
   *  distortion for the wide/center camera), or
   *  null when the container carries no such record. The values are JSON-encoded
   *  by the recorder; the export undistort path parses them. */
  wideCameraMeta(): Promise<Record<string, string> | null>;
  /** Total message count per channel topic — the stats-popover message-count +
   *  average-fps stat. Cheap on the indexed path (the MCAP statistics summary's
   *  per-channel counts); one extra sequential scan on the truncated path. A
   *  topic absent from the result had no counted messages (or no statistics
   *  summary at all → the whole map is empty, and the UI shows "—"). */
  messageCounts(): Promise<Map<string, number>>;
  close(): Promise<void>;
}

/** Read chunk size for both the indexed reader's IReadable and the streaming
 *  scan — large enough to amortize syscalls, small enough to stay polite. */
const READ_CHUNK = 512 * 1024;

class HandleReadable implements IReadable {
  constructor(private readonly handle: FileHandle) {}
  async size(): Promise<bigint> {
    return BigInt((await this.handle.stat()).size);
  }
  async read(offset: bigint, length: bigint): Promise<Uint8Array> {
    const out = new Uint8Array(Number(length));
    let done = 0;
    // Chunked: a multi-MB chunk read lands as several bounded reads instead
    // of one giant buffer request.
    while (done < out.length) {
      const want = Math.min(READ_CHUNK, out.length - done);
      const { bytesRead } = await this.handle.read(out, done, want, Number(offset) + done);
      if (bytesRead <= 0) throw new Error("Unexpected EOF reading container");
      done += bytesRead;
    }
    return out;
  }
}

function toChannel(c: McapTypes.Channel): FoveaChannel {
  return {
    id: c.id,
    topic: c.topic,
    messageEncoding: c.messageEncoding,
    // Fold messageEncoding into the metadata record too — the contract's
    // ViewerChannel carries {name, metadata} only (pinned), and the UI needs
    // to tell json/telemetry tracks from x-fovea-raw frame tracks.
    metadata: { ...Object.fromEntries(c.metadata), messageEncoding: c.messageEncoding },
  };
}

function frameBoundary(track: TargetTrack, tNs: bigint): number {
  let lo = 0;
  let hi = track.frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (track.frames[mid]!.availableAt <= tNs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function frameAfter(track: TargetTrack, tNs: bigint): TrackFrame | undefined {
  return track.frames[frameBoundary(track, tNs - 1n)];
}
function latestFrame(track: TargetTrack, tNs: bigint): TrackFrame | undefined {
  return track.frames[frameBoundary(track, tNs) - 1];
}

/** Statistics carry the exact bounds when present; the chunk index is the
 *  fallback ground truth (both are summary-section records). */
function messageBounds(reader: McapIndexedReader): { startNs: bigint; endNs: bigint } {
  const stats = reader.statistics;
  if (stats && stats.messageCount > 0n) return { startNs: stats.messageStartTime, endNs: stats.messageEndTime };
  if (!reader.chunkIndexes.length) return { startNs: 0n, endNs: 0n };
  return {
    startNs: reader.chunkIndexes.reduce(
      (a, c) => (c.messageStartTime < a ? c.messageStartTime : a),
      reader.chunkIndexes[0].messageStartTime,
    ),
    endNs: reader.chunkIndexes.reduce(
      (a, c) => (c.messageEndTime > a ? c.messageEndTime : a),
      reader.chunkIndexes[0].messageEndTime,
    ),
  };
}

// ---- footprints ------------------------------------------------------------

type FootprintTimeline = { at: bigint[]; footprints: (ViewerFootprint | null)[] };

/** Per-topic footprint timelines. `place` names the channel and time a raw
 *  frame is shown at, or null when it is not shown. */
function footprintTimelines(
  footprints: readonly FrameFootprint[],
  place: (footprint: FrameFootprint) => { topic: string; at: bigint } | null,
): Map<string, FootprintTimeline> {
  const entries = new Map<string, { at: bigint; footprint: ViewerFootprint }[]>();
  for (const footprint of footprints) {
    const where = place(footprint);
    if (!where) continue;
    let list = entries.get(where.topic);
    if (!list) entries.set(where.topic, list = []);
    const { homography, angle, path } = footprint;
    list.push({ at: where.at, footprint: { homography, angle, path } });
  }
  const out = new Map<string, FootprintTimeline>();
  for (const [topic, list] of entries) {
    list.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
    out.set(topic, { at: list.map(entry => entry.at), footprints: list.map(entry => entry.footprint) });
  }
  return out;
}

function footprintsAt(timelines: ReadonlyMap<string, FootprintTimeline>, tNs: bigint): Map<string, ViewerFootprint | null> {
  const out = new Map<string, ViewerFootprint | null>();
  for (const [topic, { at, footprints }] of timelines) {
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (at[mid]! <= tNs) lo = mid + 1;
      else hi = mid;
    }
    out.set(topic, lo ? footprints[lo - 1]! : null);
  }
  return out;
}

// ---- indexed path ---------------------------------------------------------

class IndexedSource implements FoveaSource {
  readonly truncated = false;
  readonly channels: readonly FoveaChannel[];
  readonly startNs: bigint;
  readonly endNs: bigint;
  readonly wideCameraDeclared: boolean;
  readonly exposures: readonly FrameExposure[];
  private readonly visitByTopic: Map<string, TargetTrack>;
  private readonly rawIdByTopic: Map<string, number>;
  private readonly visitByFrame = new Map<number, Map<bigint, Map<number, { id: number; at: bigint; stereo: boolean }>>>();
  private readonly footprints: Map<string, FootprintTimeline>;

  constructor(
    private readonly handle: FileHandle,
    private readonly reader: McapIndexedReader,
    bounds: { startNs: bigint; endNs: bigint },
    { tracks, exposures, footprints }: MotionRecord,
  ) {
    this.startNs = bounds.startNs;
    this.endNs = bounds.endNs;
    this.exposures = exposures;
    this.visitByTopic = new Map(tracks.map(track => [track.channel.topic, track]));
    this.rawIdByTopic = new Map([...reader.channelsById.values()].map(channel => [channel.topic, channel.id]));
    for (const track of tracks) {
      let frames = this.visitByFrame.get(track.raw.id);
      if (!frames) this.visitByFrame.set(track.raw.id, frames = new Map());
      for (const frame of track.frames) {
        let bySequence = frames.get(frame.logTime);
        if (!bySequence) frames.set(frame.logTime, bySequence = new Map());
        bySequence.set(frame.sequence, { id: track.channel.id, at: frame.availableAt, stereo: frame.stereo });
      }
    }
    this.channels = [
      ...[...reader.channelsById.values()].map(toChannel).filter(c => !this.visitByFrame.has(c.id)),
      ...tracks.map(track => track.channel),
    ];
    const topicById = new Map(this.channels.map(channel => [channel.id, channel.topic]));
    this.footprints = footprintTimelines(footprints, ({ stream, logTime, sequence }) => {
      const rawId = this.rawIdByTopic.get(stream);
      if (rawId === undefined) return null;
      const routed = this.visitByFrame.get(rawId);
      if (!routed) return { topic: stream, at: logTime };
      const bySequence = routed.get(logTime);
      const sample = bySequence?.get(sequence) ?? (bySequence?.size === 1 ? [...bySequence.values()][0] : undefined);
      const topic = sample && topicById.get(sample.id);
      return topic ? { topic, at: sample.at } : null;
    });
    // Metadata INDEX carries record names in the summary — no body read needed.
    this.wideCameraDeclared = reader.metadataIndexes.some(
      (m) => m.name === WIDE_CAMERA_METADATA_NAME,
    );
  }

  async *messages(opts: {
    startNs?: bigint;
    endNs?: bigint;
    topics?: readonly string[];
  } = {}): AsyncGenerator<FoveaMessage, void, void> {
    const topics = opts.topics && [...new Set(opts.topics.map(t => this.visitByTopic.get(t)?.raw.topic ?? t))];
    const wanted = opts.topics && new Set(opts.topics);
    const channelById = wanted && new Map(this.channels.map(channel => [channel.id, channel.topic]));
    let rawStart = opts.startNs;
    if (rawStart !== undefined) {
      for (const [topic, track] of this.visitByTopic) {
        if (wanted && !wanted.has(topic)) continue;
        const first = frameAfter(track, opts.startNs!);
        if (first && first.logTime < rawStart) rawStart = first.logTime;
      }
    }
    const deferred: FoveaMessage[] = [];
    for await (const m of this.reader.readMessages({
      startTime: rawStart,
      endTime: opts.endNs,
      topics,
    })) {
      while (deferred.length && deferred[0]!.logTime <= m.logTime) yield deferred.shift()!;
      const routed = this.visitByFrame.get(m.channelId);
      const sample = routed?.get(m.logTime)?.get(m.sequence);
      const channelId = routed ? sample?.id : m.channelId;
      if (channelId === undefined || (wanted && !wanted.has(channelById!.get(channelId)!))) continue;
      const logTime = sample?.at ?? m.logTime;
      if ((opts.startNs !== undefined && logTime < opts.startNs) ||
          (opts.endNs !== undefined && logTime > opts.endNs)) continue;
      const frame = { channelId, logTime, data: m.data, frameTimeNs: m.logTime, visitSample: sample };
      if (logTime === m.logTime) yield frame;
      else {
        deferred.push(frame);
        deferred.sort((a, b) => a.logTime < b.logTime ? -1 : a.logTime > b.logTime ? 1 : 0);
      }
    }
    yield* deferred;
  }

  footprintsAt(tNs: bigint): Map<string, ViewerFootprint | null> {
    return footprintsAt(this.footprints, tNs);
  }

  async latestBefore(
    tNs: bigint,
    topics: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, FoveaMessage>> {
    const out = new Map<string, FoveaMessage>();
    for (const topic of new Set(topics)) {
      if (signal?.aborted) break;
      const track = this.visitByTopic.get(topic);
      const ref = track && latestFrame(track, tNs);
      if (!track && this.reader.statistics && !this.reader.statistics.channelMessageCounts.get(this.rawIdByTopic.get(topic)!))
        continue;
      if (track && !ref) continue;
      if (track?.intervals && ref) {
        const active = track.intervals.find(span => span.startNs <= tNs &&
          tNs < span.endNs);
        if (!active || active.disabled || ref.logTime < active.startNs) continue;
      }
      for await (const m of this.reader.readMessages({
        startTime: ref?.logTime,
        endTime: ref?.logTime ?? tNs,
        topics: [track?.raw.topic ?? topic],
        reverse: true,
      })) {
        if (signal?.aborted) break;
        if (ref && m.sequence !== ref.sequence) continue;
        out.set(topic, {
          channelId: track?.channel.id ?? m.channelId, logTime: ref?.availableAt ?? m.logTime, data: m.data,
          frameTimeNs: m.logTime, visitSample: ref && { at: ref.availableAt, stereo: ref.stereo },
        });
        break;
      }
    }
    return out;
  }

  async channelSpans(): Promise<Map<string, { startNs: bigint; endNs: bigint }>> {
    const out = new Map<string, { startNs: bigint; endNs: bigint }>();
    for (const c of this.channels) {
      const track = this.visitByTopic.get(c.topic);
      if (track) {
        out.set(c.topic, { startNs: track.frames[0]!.availableAt, endNs: track.frames.at(-1)!.availableAt });
        continue;
      }
      if (this.reader.statistics && !this.reader.statistics.channelMessageCounts.get(c.id)) continue;
      // The chunk index serves both the first (forward) and last (reverse)
      // message of a topic with a single record pulled from each direction.
      let first: bigint | undefined;
      let last: bigint | undefined;
      for await (const m of this.reader.readMessages({ topics: [c.topic] })) {
        first = m.logTime;
        break;
      }
      if (first === undefined) continue; // channel carried no message
      for await (const m of this.reader.readMessages({ topics: [c.topic], reverse: true })) {
        last = m.logTime;
        break;
      }
      out.set(c.topic, { startNs: first, endNs: last ?? first });
    }
    return out;
  }

  async channelTimeline(): Promise<Map<string, ChannelTimeline>> {
    const out = new Map<string, ChannelTimeline>();
    const raw = new Map<number, number[]>();
    for (const channel of this.channels) {
      const track = this.visitByTopic.get(channel.topic);
      if (!track) {
        if (channel.messageEncoding !== "json") raw.set(channel.id, []);
        continue;
      }
      out.set(channel.topic, {
        frameTimesNs: Float64Array.from(track.frames, frame => Number(frame.logTime - this.startNs)).sort(),
        intervals: track.intervals?.map(span => ({
          startNs: Number(span.startNs - this.startNs),
          endNs: Number((span.endNs > this.endNs ? this.endNs : span.endNs) - this.startNs),
          disabled: span.disabled,
          ...(span.endNs === this.endNs && { endExclusive: true }),
        })),
      });
    }
    const readable = new HandleReadable(this.handle);
    // Message Index records sit just after the chunk payload. Batch adjacent
    // channel indexes in one read per relevant chunk without loading frames.
    for (const chunk of this.reader.chunkIndexes) {
      if (![...chunk.messageIndexOffsets.keys()].some(id => raw.has(id))) continue;
      const data = await readable.read(chunk.chunkStartOffset + chunk.chunkLength, chunk.messageIndexLength);
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      for (let offset = 0; offset + 9 <= view.byteLength;) {
        const end = offset + 9 + Number(view.getBigUint64(offset + 1, true));
        if (end > view.byteLength) throw new Error("Invalid MCAP Message Index length");
        if (view.getUint8(offset) === Opcode.MESSAGE_INDEX && end >= offset + 15) {
          const times = raw.get(view.getUint16(offset + 9, true));
          const size = view.getUint32(offset + 11, true);
          if (size % 16 || offset + 15 + size !== end) throw new Error("Invalid MCAP Message Index entries");
          if (times) for (let pos = offset + 15; pos < end; pos += 16)
            times.push(Number(view.getBigUint64(pos, true) - this.startNs));
        }
        offset = end;
      }
    }
    for (const channel of this.channels) {
      const times = raw.get(channel.id);
      if (times?.length) out.set(channel.topic, { frameTimesNs: Float64Array.from(times).sort() });
    }
    return out;
  }

  async wideCameraMeta(): Promise<Record<string, string> | null> {
    if (!this.wideCameraDeclared) return null;
    // The metadata INDEX names the record; read its body on demand (no scan).
    for await (const m of this.reader.readMetadata({ name: WIDE_CAMERA_METADATA_NAME }))
      return Object.fromEntries(m.metadata);
    return null;
  }

  async messageCounts(): Promise<Map<string, number>> {
    // Per-channel counts ride the statistics summary (id-keyed) — no body read.
    const counts = this.reader.statistics?.channelMessageCounts;
    const out = new Map<string, number>();
    for (const [topic, track] of this.visitByTopic) out.set(topic, track.frames.length);
    if (!counts) return out;
    const topicById = new Map(this.channels.map((c) => [c.id, c.topic]));
    for (const [id, n] of counts) {
      const topic = topicById.get(id);
      if (topic) out.set(topic, Number(n));
    }
    return out;
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}

// ---- streaming fallback (footerless) --------------------------------------

/** Stream one sequential pass of the file through a fresh McapStreamReader,
 *  yielding each record as it parses. Because it is an async generator, the
 *  caller pulls records one at a time — the `yield` applies natural
 *  backpressure, so a full-file playback of a large crash artifact never
 *  materializes the recovered messages into an array. A parse error on the
 *  truncated tail ends the pass (everything before it was recovered). Stops at
 *  DataEnd/Footer for a well-formed file. Early
 *  consumer break (`return()`) unwinds here without tripping the catch. */
async function* scanRecords(
  handle: FileHandle,
): AsyncGenerator<McapTypes.TypedMcapRecord, void, void> {
  const reader = new McapStreamReader({ validateCrcs: false });
  const buf = new Uint8Array(READ_CHUNK);
  let offset = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      if (bytesRead <= 0) return;
      offset += bytesRead;
      reader.append(buf.subarray(0, bytesRead).slice());
      let record: McapTypes.TypedMcapRecord | undefined;
      while ((record = reader.nextRecord())) {
        if (record.type === "DataEnd" || record.type === "Footer") return;
        yield record;
      }
    }
  } catch {
    // Truncated/corrupt tail: every complete record already yielded is the
    // recovered content — stop cleanly.
    return;
  }
}

class TruncatedSource implements FoveaSource {
  readonly truncated = true;
  private footprints = new Map<string, FootprintTimeline>();

  private constructor(
    private readonly handle: FileHandle,
    readonly channels: readonly FoveaChannel[],
    readonly startNs: bigint,
    readonly endNs: bigint,
    readonly wideCameraDeclared: boolean,
    private readonly wideMeta: Record<string, string> | null,
    private readonly frameTimes: ReadonlyMap<number, bigint[]>,
    private readonly recovered: RecordingContainer,
  ) {}

  static async open(handle: FileHandle, opts: { readRecord: boolean }): Promise<TruncatedSource> {
    const channels: FoveaChannel[] = [];
    let startNs: bigint | null = null;
    let endNs: bigint | null = null;
    const frameTimes = new Map<number, bigint[]>();
    let wideCamera = false;
    let wideMeta: Record<string, string> | null = null;
    let session: Record<string, string> | null = null;
    const attachments = new Map<string, Uint8Array[]>();
    const recordMessages = new Map<number, { logTime: bigint; data: Uint8Array }[]>();
    // The initial index pass must see the whole recovered stream (it needs
    // full time bounds), retaining timestamps but no frame data.
    for await (const record of scanRecords(handle)) {
      if (record.type === "Channel") {
        if (!channels.some((c) => c.id === record.id)) {
          channels.push(toChannel(record));
          if (record.messageEncoding !== "json") frameTimes.set(record.id, []);
          if (opts.readRecord && RECORD_TOPICS.has(record.topic)) recordMessages.set(record.id, []);
        }
      } else if (record.type === "Message") {
        frameTimes.get(record.channelId)?.push(record.logTime);
        recordMessages.get(record.channelId)?.push({ logTime: record.logTime, data: record.data });
        if (startNs === null || record.logTime < startNs) startNs = record.logTime;
        if (endNs === null || record.logTime > endNs) endNs = record.logTime;
      } else if (record.type === "Metadata" && record.name === WIDE_CAMERA_METADATA_NAME) {
        wideCamera = true;
        wideMeta = Object.fromEntries(record.metadata);
      } else if (record.type === "Metadata" && record.name === SESSION_METADATA_NAME) {
        session = Object.fromEntries(record.metadata);
      } else if (record.type === "Attachment" && opts.readRecord) {
        const parts = attachments.get(record.name) ?? [];
        parts.push(record.data);
        attachments.set(record.name, parts);
      }
    }
    const idByTopic = new Map(channels.map(channel => [channel.topic, channel.id]));
    const byTime = (a: { logTime: bigint }, b: { logTime: bigint }) =>
      a.logTime < b.logTime ? -1 : a.logTime > b.logTime ? 1 : 0;
    return new TruncatedSource(handle, channels, startNs ?? 0n, endNs ?? 0n, wideCamera, wideMeta, frameTimes, {
      session, channels, startNs: startNs ?? 0n, endNs: endNs ?? 0n,
      attachmentNames: [...attachments.keys()],
      readAttachment: async name => attachments.get(name) ?? [],
      async *readMessages(topic) {
        yield* (recordMessages.get(idByTopic.get(topic)!) ?? []).toSorted(byTime);
      },
    });
  }

  /** Footprints only: target tracks need the indexed path. */
  async readRecord(read: RecordingReader): Promise<void> {
    const { footprints } = await read(this.recovered);
    this.footprints = footprintTimelines(footprints, ({ stream, logTime }) => ({ topic: stream, at: logTime }));
  }

  get session() {
    return this.recovered.session;
  }

  footprintsAt(tNs: bigint): Map<string, ViewerFootprint | null> {
    return footprintsAt(this.footprints, tNs);
  }

  async channelTimeline(): Promise<Map<string, ChannelTimeline>> {
    const out = new Map<string, ChannelTimeline>();
    for (const channel of this.channels) {
      const times = this.frameTimes.get(channel.id);
      if (times?.length) out.set(channel.topic, {
        frameTimesNs: Float64Array.from(times, time => Number(time - this.startNs)).sort(),
      });
    }
    return out;
  }

  async wideCameraMeta(): Promise<Record<string, string> | null> {
    return this.wideMeta;
  }

  async *messages(opts: {
    startNs?: bigint;
    endNs?: bigint;
    topics?: readonly string[];
  } = {}): AsyncGenerator<FoveaMessage, void, void> {
    const ids = this.topicIds(opts.topics);
    // Stream records straight through the async scan: one record in
    // flight at a time, so playing back a large crash artifact never buffers
    // the recovered messages into an array.
    for await (const record of scanRecords(this.handle)) {
      if (record.type !== "Message") continue;
      if (opts.startNs !== undefined && record.logTime < opts.startNs) continue;
      if (opts.endNs !== undefined && record.logTime > opts.endNs) continue;
      if (ids && !ids.has(record.channelId)) continue;
      yield {
        channelId: record.channelId,
        logTime: record.logTime,
        data: record.data,
      };
    }
  }

  async latestBefore(
    tNs: bigint,
    topics: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, FoveaMessage>> {
    const ids = this.topicIds(topics)!;
    const topicById = new Map(
      this.channels.filter((c) => ids.has(c.id)).map((c) => [c.id, c.topic]),
    );
    const out = new Map<string, FoveaMessage>();
    for await (const record of scanRecords(this.handle)) {
      if (signal?.aborted) break;
      if (record.type !== "Message" || record.logTime > tNs || !ids.has(record.channelId))
        continue;
      // Sequential pass, keep-last: the final survivor per topic is the
      // latest ≤ tNs (bounded by topic count, not message count).
      out.set(topicById.get(record.channelId)!, {
        channelId: record.channelId,
        logTime: record.logTime,
        data: record.data,
      });
    }
    return out;
  }

  private topicIds(topics?: readonly string[]): Set<number> | null {
    if (!topics) return null;
    const wanted = new Set(topics);
    return new Set(this.channels.filter((c) => wanted.has(c.topic)).map((c) => c.id));
  }

  async channelSpans(): Promise<Map<string, { startNs: bigint; endNs: bigint }>> {
    const topicById = new Map(this.channels.map((c) => [c.id, c.topic]));
    const byId = new Map<number, { startNs: bigint; endNs: bigint }>();
    // One extra sequential scan (crash-recovery edge case), min/max per channel.
    for await (const record of scanRecords(this.handle)) {
      if (record.type !== "Message") continue;
      const cur = byId.get(record.channelId);
      if (!cur) byId.set(record.channelId, { startNs: record.logTime, endNs: record.logTime });
      else {
        if (record.logTime < cur.startNs) cur.startNs = record.logTime;
        if (record.logTime > cur.endNs) cur.endNs = record.logTime;
      }
    }
    const out = new Map<string, { startNs: bigint; endNs: bigint }>();
    for (const [id, span] of byId) {
      const topic = topicById.get(id);
      if (topic) out.set(topic, span);
    }
    return out;
  }

  async messageCounts(): Promise<Map<string, number>> {
    const topicById = new Map(this.channels.map((c) => [c.id, c.topic]));
    const byId = new Map<number, number>();
    // One extra sequential scan (crash-recovery edge case), tally per channel.
    for await (const record of scanRecords(this.handle)) {
      if (record.type !== "Message") continue;
      byId.set(record.channelId, (byId.get(record.channelId) ?? 0) + 1);
    }
    const out = new Map<string, number>();
    for (const [id, n] of byId) {
      const topic = topicById.get(id);
      if (topic) out.set(topic, n);
    }
    return out;
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}

// ---- entry ---------------------------------------------------------------

/** Open a `.fovea` container: indexed when the footer/summary is intact,
 *  streaming re-index fallback otherwise. */
export async function openFovea(path: string, opts: { groupVisits?: boolean } = {}): Promise<FoveaSource> {
  const handle = await open(path, "r");
  let reader: McapIndexedReader;
  try {
    reader = await McapIndexedReader.Initialize({ readable: new HandleReadable(handle) });
  } catch {
    // No/invalid footer or summary section — crash-truncated recording.
    const source = await TruncatedSource.open(handle, { readRecord: !!opts.groupVisits });
    const read = opts.groupVisits && recordingReader(source.session);
    if (read) await source.readRecord(read).catch(error =>
      console.warn("[viewer] could not read the recovered exposure evidence:", error));
    return source;
  }
  const bounds = messageBounds(reader);
  let record: MotionRecord = { tracks: [], exposures: [], footprints: [] };
  if (opts.groupVisits) {
    try {
      const session = await sessionMetadata(reader);
      const read = recordingReader(session);
      if (read) record = await read({
        session,
        channels: [...reader.channelsById.values()].map(toChannel),
        ...bounds,
        attachmentNames: reader.attachmentIndexes.map(index => index.name),
        readAttachment: async name => {
          const parts: Uint8Array[] = [];
          for await (const attachment of reader.readAttachments({ name })) parts.push(attachment.data);
          return parts;
        },
        async *readMessages(topic) {
          for await (const message of reader.readMessages({ topics: [topic] }))
            yield { logTime: message.logTime, data: message.data };
        },
      });
    } catch (error) {
      console.warn("[viewer] could not read the recorded exposure evidence:", error);
    }
  }
  return new IndexedSource(handle, reader, bounds, record);
}

async function sessionMetadata(reader: McapIndexedReader): Promise<Record<string, string> | null> {
  if (!reader.metadataIndexes.some(index => index.name === SESSION_METADATA_NAME)) return null;
  for await (const record of reader.readMetadata({ name: SESSION_METADATA_NAME }))
    return Object.fromEntries(record.metadata);
  return null;
}

/** Files without a format version predate exposure records. */
function recordingReader(session: Record<string, string> | null): RecordingReader | null {
  const version = session?.[RECORDING_FORMAT_KEY];
  if (version === undefined) return readLegacyRecording;
  return version === RECORDING_FORMAT_VERSION ? readMotionRecording : null;
}
