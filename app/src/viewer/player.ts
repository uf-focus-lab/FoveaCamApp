// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Per-file playback engine: timestamp-paced replay of one open `FoveaSource`,
// generation-guarded, transport-agnostic (hooks + injectable clock/meter).
// spec: docs/spec/application/viewer.md#player

import type { Mat } from "core/Vision";
import type { PlaybackDoc, StreamLiveStats, ViewerFootprint } from "./protocol.js";
import type { FrameDecoder } from "./decode.js";
import { RECORD_TOPICS, type FoveaChannel, type FoveaMessage, type FoveaSource } from "./source.js";

/** Playback accounting hooks (structurally a subset of the orchestrator's
 *  `WorkloadHandle`). The standalone viewer has no workload registry — the
 *  default meter is a no-op;
 *  tests inject a recorder to assert ingest/emit/drop accounting. */
export interface PlayerMeter {
  ingest(input: string): void;
  emit(output: string): void;
  drop(cause: string): void;
  /** Wrap the synchronous decode+publish of one frame (utilization timing). */
  measure(fn: () => void): void;
  dispose(): void;
}

export const nullMeter: PlayerMeter = {
  ingest: () => {},
  emit: () => {},
  drop: () => {},
  measure: (fn) => fn(),
  dispose: () => {},
};

export interface PlayerClock {
  /** Monotonic milliseconds. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

const defaultClock: PlayerClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** A frame later than this behind its due time is skipped (drop("late")),
 *  not published — the pacing contract degrades by dropping. */
const LATE_SKIP_MS = 200;

/** Playback position/`playing` are pushed through `emitPosition` at most this
 *  often mid-playback (plus immediately on play/pause/seek/end). */
const POSITION_UPDATE_MS = 250;

/** Sliding window for the live decode-rate stat (stats popover): decode
 *  timestamps older than this are dropped before the rate is computed. */
const RATE_WINDOW_MS = 2000;
const descriptorDecoder = new TextDecoder();

export interface PlayerHooks {
  /** Publish one decoded display frame for a channel topic. */
  publishFrame(topic: string, mat: Mat<Uint8Array>, convertMs: number, visitSample?: { at: bigint; stereo: boolean }, frameTimeNs?: bigint): void;
  /** The footprint of a channel's latest frame at the playhead changed. */
  emitFootprint?: (channel: string, footprint: ViewerFootprint | null) => void;
  /** Latest replayed DESCRIPTOR document for a json channel
   *  (multi-fovea `fovea/<target>` tracks — bbox overlay data).
   *  Keyed by channel topic; latest-wins at playback rate (the nearest-sample
   *  the overlay draws). Absent → descriptor tracks are ingested + dropped. */
  emitDescriptor?: (topic: string, doc: PlaybackDoc) => void;
  /** Position/playing changed (throttled during playback). */
  emitPosition(positionNs: number, playing: boolean): void;
}

export interface Player {
  readonly positionNs: number;
  readonly playing: boolean;
  play(rate: number): void;
  pause(): void;
  /** Jump to `tNs` (relative). Paused: republish latest-before frames so a
   *  scrub redraws. Playing: resume from there. */
  seek(tNs: number): Promise<void>;
  /** Restrict which FRAME channels are decoded: a
   *  channel absent from the set is ingested + dropped without decode. `null`
   *  = decode all frame channels (the default). Newly-enabled channels get a
   *  seek-refresh at the current position while paused so they repaint. */
  setEnabled(channels: readonly string[] | null): void;
  /** LIVE per-channel stats for the right-click stats popover: frames decoded,
   *  recent decode rate, and the log-time of the frame currently shown for the
   *  channel. A never-decoded channel reports zeros / null. */
  liveStats(topic: string): StreamLiveStats;
  close(): Promise<void>;
}

export function createPlayer(
  source: FoveaSource,
  decoderFor: (channel: FoveaChannel) => Promise<FrameDecoder>,
  workload: PlayerMeter,
  hooks: PlayerHooks,
  clock: PlayerClock = defaultClock,
): Player {
  const durationNs = Number(source.endNs - source.startNs);
  const channelById = new Map(source.channels.map((c) => [c.id, c]));
  // Frame channels = everything except json-encoded tracks; descriptor
  // topics = json tracks other than the record channels the source consumed
  // at open (their latest-before doc is republished on a paused scrub like
  // frames are).
  const frameTopics = source.channels
    .filter((c) => c.messageEncoding !== "json")
    .map((c) => c.topic);
  const descriptorTopics = source.channels
    .filter((c) => c.messageEncoding === "json" && !RECORD_TOPICS.has(c.topic))
    .map((c) => c.topic);

  const shownFootprints = new Map<string, ViewerFootprint | null>();
  function refreshFootprints(absNs: bigint): void {
    if (!hooks.emitFootprint || !source.footprintsAt) return;
    for (const [channel, footprint] of source.footprintsAt(absNs)) {
      if (shownFootprints.has(channel) && shownFootprints.get(channel) === footprint) continue;
      shownFootprints.set(channel, footprint);
      hooks.emitFootprint(channel, footprint);
    }
  }

  const decoders = new Map<number, Promise<FrameDecoder | null>>();
  function decoder(channel: FoveaChannel): Promise<FrameDecoder | null> {
    let d = decoders.get(channel.id);
    if (!d) {
      // A channel that can't build a decoder (foreign dtype) is skipped —
      // and accounted — for the rest of this file's lifetime, never fatal.
      d = decoderFor(channel).catch(() => null);
      decoders.set(channel.id, d);
    }
    return d;
  }

  let positionNs = 0; // relative, 0..durationNs
  let playing = false;
  let rate = 1; // last requested playback rate — reused by seek-while-playing
  let generation = 0;
  let closed = false;
  let lastUpdateAt = -Infinity;
  // Paused-scrub coalescing (LATEST-WINS): a flood of scrub seeks (a playhead
  // drag fires one per pointermove) must NOT queue a full latest-before+decode
  // per message. `pendingSeekNs` holds the NEWEST paused-scrub target; a single
  // running refresh loop (`seekRefreshing`) consumes the latest and drops the
  // rest, and `republishAt` aborts as soon as a newer target lands — so the
  // decode node follows the latest seek instead of trailing the backlog.
  let pendingSeekNs: number | null = null;
  let activeSeek: AbortController | null = null;
  let seekRefreshing = false;
  // Enabled frame-channel gate: null = decode every frame channel;
  // a Set restricts decode to those topics (others ingest + drop). json
  // (telemetry/descriptor) channels are never gated — they're cheap and feed
  // overlays regardless of which tiles are shown.
  let enabled: Set<string> | null = null;
  const frameTopicSet = new Set(frameTopics);
  // Live per-channel decode stats for the stats popover (out-of-band from the
  // coarse PlayerMeter accounting): frames decoded, a sliding window of recent
  // decode wall-times (→ rate), and the log-time of the frame last shown.
  const live = new Map<string, { decoded: number; lastFrameNs: number | null; recent: number[] }>();
  function noteDecode(topic: string, relNs: number): void {
    let s = live.get(topic);
    if (!s) {
      s = { decoded: 0, lastFrameNs: null, recent: [] };
      live.set(topic, s);
    }
    s.decoded++;
    s.lastFrameNs = relNs;
    const now = clock.now();
    s.recent.push(now);
    while (s.recent.length > 0 && now - s.recent[0]! > RATE_WINDOW_MS) s.recent.shift();
  }

  function startLoop(myGeneration: number): void {
    void runLoop(myGeneration, rate).catch((e) => {
      workload.drop("error");
      console.error("[viewer] playback loop failed:", e);
    });
  }

  function pushUpdate(force: boolean): void {
    const t = clock.now();
    if (!force && t - lastUpdateAt < POSITION_UPDATE_MS) return;
    lastUpdateAt = t;
    hooks.emitPosition(positionNs, playing);
  }

  async function handleMessage(msg: FoveaMessage, lateMs: number, myGeneration: number): Promise<void> {
    const channel = channelById.get(msg.channelId);
    if (!channel) return;
    workload.ingest(channel.topic);
    if (channel.messageEncoding === "json") {
      if (RECORD_TOPICS.has(channel.topic)) return;
      try {
        // Descriptor track (`fovea/<target>`): latest-wins per topic; no
        // hook → ingest-and-drop (still accounted above).
        const doc = JSON.parse(descriptorDecoder.decode(msg.data)) as PlaybackDoc;
        hooks.emitDescriptor?.(channel.topic, doc);
        workload.emit("descriptors");
      } catch {
        workload.drop("undecodable");
      }
      return;
    }
    // Enabled-set gate: a frame channel that isn't currently
    // displayed is ingested + dropped BEFORE the (expensive) decode.
    if (enabled && !enabled.has(channel.topic)) {
      workload.drop("disabled");
      return;
    }
    if (lateMs > LATE_SKIP_MS) {
      workload.drop("late");
      return;
    }
    const decode = await decoder(channel);
    if (myGeneration !== generation) return;
    if (!decode) {
      workload.drop("undecodable");
      return;
    }
    try {
      workload.measure(() => {
        const t0 = clock.now();
        const mat = decode(msg.data);
        hooks.publishFrame(channel.topic, mat, clock.now() - t0, msg.visitSample, msg.frameTimeNs ?? msg.logTime);
      });
      noteDecode(channel.topic, Number(msg.logTime - source.startNs));
      workload.emit("frames");
    } catch {
      workload.drop("undecodable");
    }
  }

  async function runLoop(myGeneration: number, rate: number): Promise<void> {
    const anchorNs = positionNs;
    const anchorMs = clock.now();
    try {
      for await (const msg of source.messages({
        startNs: source.startNs + BigInt(Math.round(positionNs)),
      })) {
        if (myGeneration !== generation) return;
        const relNs = Number(msg.logTime - source.startNs);
        const dueMs = (relNs - anchorNs) / 1e6 / rate;
        const wait = dueMs - (clock.now() - anchorMs);
        if (wait > 1) await clock.sleep(wait);
        if (myGeneration !== generation) return;
        await handleMessage(msg, Math.max(0, -wait), myGeneration);
        if (myGeneration !== generation) return;
        refreshFootprints(msg.logTime);
        positionNs = relNs;
        pushUpdate(false);
      }
      // End of file: land on the end, stop.
      if (myGeneration !== generation) return;
      positionNs = durationNs;
      playing = false;
      pushUpdate(true);
    } catch (e) {
      if (myGeneration !== generation) return;
      playing = false;
      pushUpdate(true);
      throw e;
    }
  }

  async function republishAt(tNs: number, signal: AbortSignal): Promise<void> {
    const myGeneration = generation;
    const at = source.startNs + BigInt(Math.round(tNs));
    shownFootprints.clear();
    refreshFootprints(at);
    const topics = [...frameTopics.filter(topic => !enabled || enabled.has(topic)), ...descriptorTopics];
    if (topics.length === 0) return;
    const latest = await source.latestBefore(at, topics, signal);
    for (const msg of latest.values()) {
      if (signal.aborted || myGeneration !== generation) return;
      await handleMessage(msg, 0, myGeneration);
    }
  }

  return {
    get positionNs() {
      return positionNs;
    },
    get playing() {
      return playing;
    },

    play(newRate: number): void {
      if (closed) return;
      if (!(newRate > 0)) throw new Error(`invalid playback rate ${newRate}`);
      rate = newRate;
      pendingSeekNs = null;
      activeSeek?.abort();
      const myGeneration = ++generation; // re-pace: replaces any running loop
      if (positionNs >= durationNs) positionNs = 0; // replay from the top
      shownFootprints.clear();
      playing = true;
      pushUpdate(true);
      startLoop(myGeneration);
    },

    pause(): void {
      if (closed) return;
      if (!playing) return;
      generation++;
      activeSeek?.abort();
      playing = false;
      if (seekRefreshing) void this.seek(positionNs);
      pushUpdate(true);
    },

    async seek(tNs: number): Promise<void> {
      if (closed) return;
      ++generation;
      activeSeek?.abort();
      positionNs = Math.min(Math.max(0, tNs), durationNs);
      pendingSeekNs = positionNs;
      pushUpdate(true);
      if (seekRefreshing) return;
      seekRefreshing = true;
      try {
        while (pendingSeekNs !== null && !closed) {
          const target = pendingSeekNs;
          pendingSeekNs = null;
          const controller = new AbortController();
          activeSeek = controller;
          await republishAt(target, controller.signal);
        }
        if (!closed && !activeSeek?.signal.aborted) {
          pushUpdate(true);
          if (playing) startLoop(generation);
        }
      } finally {
        activeSeek = null;
        seekRefreshing = false;
      }
    },

    setEnabled(channels: readonly string[] | null): void {
      if (closed) return;
      const prev = enabled;
      enabled = channels ? new Set(channels) : null;
      // Newly-enabled frame channels get a paused seek-refresh so they repaint
      // at the playhead immediately (during playback their frames stream in on
      // their own). Skip while playing — the running loop already feeds them.
      if (playing) return;
      const added = [...(enabled ?? frameTopicSet)].filter(
        (t) => frameTopicSet.has(t) && !(prev ? prev.has(t) : true),
      );
      if (added.length === 0) return;
      void this.seek(positionNs).catch((error) => {
        workload.drop("error");
        console.error("[viewer] enable-refresh failed:", error);
      });
    },

    liveStats(topic: string): StreamLiveStats {
      const s = live.get(topic);
      if (!s) return { decoded: 0, rateHz: 0, lastFrameNs: null };
      // Rate over the retained window: (n-1) intervals across their wall-span.
      const now = clock.now();
      const recent = s.recent.filter((t) => now - t <= RATE_WINDOW_MS);
      const spanMs = recent.length >= 2 ? recent[recent.length - 1]! - recent[0]! : 0;
      const rateHz = spanMs > 0 ? ((recent.length - 1) / spanMs) * 1000 : 0;
      return { decoded: s.decoded, rateHz, lastFrameNs: s.lastFrameNs };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      activeSeek?.abort();
      generation++;
      playing = false;
      await source.close();
      workload.dispose();
    },
  };
}
