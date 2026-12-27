// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Transport-agnostic RPC duplex shared by the orchestrator process and the renderer
// client. Knows nothing about Electron or Vue — it speaks over an Endpoint (a minimal
// postMessage/onmessage pair), so the same Channel runs on a DOM MessagePort (renderer)
// and an Electron MessagePortMain (orchestrator). Three message shapes ride one channel:
// request/response (by id), event (state + telemetry, by topic), frame (payloads, by topic).
// spec: docs/spec/orchestration/orchestrator-protocol.md#protocol

import { RollingStats } from "../util/rolling.js";
import { ratePerSec, snapshotWindow, type SampleStats } from "./stats.js";
import { withFrameMeta } from "./frame-payload.js";
import type { ControlMeter } from "./control-meter.js";
import type { ProgressItem } from "./progress.js";

export type Serializable =
  | null
  | undefined
  | boolean
  | number
  | string
  | bigint
  | Serializable[]
  | { [key: string]: Serializable }
  | ArrayBuffer
  | ArrayBufferView;

/**
 * Per-frame profiling metadata. Producer-set fields (`tCapture`, `convertMs`)
 * are optional — filled in by whichever session measured them (currently the
 * registry's shared preview loop only); `seq`/`tPublish` are always stamped by
 * `Channel.sendFrame` itself, since only the transport sees actual send order
 * and wire time. `tReceive`/`tDisplay` are stamped renderer-side by
 * `client.ts`. All timestamps share the host `Date.now()` clock — same-machine
 * processes, no cross-clock correlation needed (unlike the native Aravis buffer
 * timestamp, which is a separate device clock domain). `deviceTimestamp` and
 * `systemTimestamp` are copied from native `Frame` objects before release when
 * the producer has them.
 */
export type FrameMeta = {
  /** Verified delivered gain of an associated rolling visit. */
  gain?: { requestedGainDb: number; physicalGainDb: number | null; digitalGainDb: number; auto?: true };
  /** If present, the preview pixels already incorporate the visit digital gain. */
  gainApplied?: boolean;
  blackLevelPct?: number;
  /** Per-topic send counter, assigned per `sendFrame` call (including calls
   *  that get coalesced away by the backpressure gate). A gap between two
   *  *received* `seq` values is exactly the number of frames the backpressure
   *  gate dropped in between. */
  seq?: number;
  /** ms when this frame's pixel data became available, where measured;
   *  for frames the producer didn't stamp, `Channel.sendFrame` defaults it
   *  to its own call time — which is *before* `tPublish` if the frame sits
   *  gated behind an in-flight one, not equal to it. */
  tCapture?: number;
  /** ms spent converting the raw sensor frame to the display format, where
   *  measured. */
  convertMs?: number;
  /** Camera/device-clock timestamp from Aravis, when available. */
  deviceTimestamp?: bigint;
  /** Host system timestamp from Aravis, when available. */
  systemTimestamp?: bigint;
  /** ms when `Channel` actually posted this frame on the wire — not when
   *  `sendFrame` was called, since a frame can sit gated behind an in-flight
   *  one first. */
  tPublish?: number;
  /** ms when the renderer's `Channel` received this frame. */
  tReceive?: number;
  /** ms when the rAF-coalesced ref actually updated (the frame that lost the
   *  coalescing race never gets this stamp). */
  tDisplay?: number;
  // The client-only `source` stream address is NOT part of this WIRE type — it
  // never crosses the wire; the renderer stamps it onto each DISPLAYED payload
  // at its ref chokepoints (`StreamPayload` in client.ts), keeping `FrameMeta`
  // transport-only.
};

export type ShmFrameRef = {
  seg: string;
  gen: number;
  seq: bigint;
  retries?: number;
};

/** Raw frame payload as it crosses the process boundary. */
export type FramePayload = {
  data?: ArrayBuffer;
  shape: number[];
  channels: number;
  meta?: FrameMeta;
  shm?: ShmFrameRef;
};

export type FrameCounterStats = {
  offered: number;
  sent: number;
  coalesced: number;
  bytes: number;
};

export type FrameTimingStats = SampleStats;

export type FrameTopicStats = FrameCounterStats & {
  window: {
    startedAt: number;
    snapshotAt: number;
    uptimeMs: number;
  };
  rates: {
    offeredPerSec: number;
    sentPerSec: number;
    coalescedPerSec: number;
    bytesPerSec: number;
  };
  timing: {
    convertMs: FrameTimingStats;
  };
};

// --- Contract -----------------------------------------------------------

/** A typed command signature; `cmd<Arg, Ret>()` is a phantom value (no logic
 *  ships to the renderer) used only to carry the types. */
export type Command<Arg = void, Ret = void> = { arg: Arg; ret: Ret };

/** The bare overload keeps `cmd()` at `Command<void, void>`; a single generic
 *  signature would infer `any` from the contract's contextual type. */
export function cmd(): Command<void, void>;
export function cmd<Arg, Ret = void>(): Command<Arg, Ret>;
export function cmd(): Command<unknown, unknown> {
  return undefined as unknown as Command<unknown, unknown>;
}

/**
 * The single source of truth for one session, importable by both processes.
 * `state` / `telemetry` carry runtime initial values (used as renderer ref
 * seeds and server defaults); `frames` lists channel names; `commands` is types
 * only via {@link cmd}.
 */
/** A telemetry key delivered under renderer credit: one message in flight per
 *  channel, later patches merged meanwhile, encoded per channel. */
export type CreditedStream<V extends object = any, W = any> = {
  /** Per-channel encoder; a fresh one starts from a full value. */
  packer(): (patch: Partial<V>) => W;
  /** Per-channel decoder; throws when the patch needs a full value. */
  merger(): (previous: V, wire: W) => V;
};

export type Contract = {
  state: Record<string, Serializable>;
  telemetry: Record<string, Serializable>;
  frames: readonly string[];
  commands: Record<string, Command<any, any>>;
  /** Opens cameras while active: idled by force before an app switch, a camera
   *  handoff and process end. */
  hardware?: true;
  /** What a caller asked for, made admissible: takes and returns the whole state, and is pure.
   *  What only the hardware can refuse is refused by the session's `watch`. */
  normalise?(next: any, previous: any): any;
  /** State a peer may claim: every widget that edits it stands in a `ClaimBadge`. */
  claimable?: readonly string[];
  /** State the session's own loops write what they find to. A recording holds only what is set. */
  found?: readonly string[];
  /** Telemetry keys delivered as credited streams, read only by views that open them. */
  streams?: Record<string, CreditedStream>;
};

export function defineContract<C extends Contract>(
  contract: C & { normalise?(next: C["state"], previous: C["state"]): C["state"]; claimable?: readonly (keyof C["state"])[]; found?: readonly (keyof C["state"])[] },
): C {
  return contract;
}

export type StateOf<C extends Contract> = C["state"];
export type TelemetryOf<C extends Contract> = C["telemetry"];
export type FrameOf<C extends Contract> = C["frames"][number];
export type CommandsOf<C extends Contract> = C["commands"];

// --- Wire format --------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

type Req = { k: "req"; id: number; m: string; p: any };
type Res = { k: "res"; id: number; ok: boolean; v?: any; e?: string; /** The error's own `code`. */ c?: string };
type Evt = { k: "evt"; t: string; d: any };
type Frame = { k: "frame"; t: string; f: FramePayload };
// Frame acknowledgement — the receiver returns one per delivered frame so the
// sender can keep at most one frame in flight per topic (latest-wins drop).
type Fack = { k: "fack"; t: string };
// Frame interest: the receiver holds a topic open while any of its views reads
// it (`on` false once the last one unmounts); the sender only sends frames to
// channels that hold the topic.
type FrameInterest = { k: "finterest"; t: string; on: boolean };
type Wire = Req | Res | Evt | Frame | Fack | FrameInterest;

export type SessionSubscription = {
  name: string;
  passive?: boolean;
  scope?: number;
};

export type SessionSubscriptionPayload = string | SessionSubscription;

/** Minimal duplex an `Endpoint` must provide; adapters wrap DOM and Electron
 *  ports onto this shape (see client.ts / orchestrator/runtime.ts). */
export interface Endpoint {
  post(data: Wire, transfer?: Transferable[]): void;
  onMessage(cb: (data: Wire) => void): void;
  close?(): void;
}

type Handler = (params: any) => any;
type Listener = (data: any) => void;
type FrameListener = (payload: FramePayload) => void;

export class Channel {
  private seq = 0;
  private closed = false;
  private readonly pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: any) => void }
  >();
  private readonly handlers = new Map<string, Handler>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly frameListeners = new Map<string, Set<FrameListener>>();
  // Backpressure (sender side): topics with a frame awaiting its ack, and the
  // latest payload deferred until that ack arrives (older ones are dropped).
  private readonly frameInflight = new Set<string>();
  private readonly framePending = new Map<string, FramePayload>();
  // Per-topic send counter for `FrameMeta.seq` — incremented on every
  // `sendFrame` call, including ones later overwritten in `framePending`, so
  // gaps in the *received* sequence measure exactly what the backpressure
  // gate dropped.
  private readonly frameSeq = new Map<string, number>();
  // Per-topic send/coalesce/byte counters (perf substrate) —
  // sender-side ground truth; the receiver's inspector OSD only *infers*
  // drops from `seq` gaps, so the two cross-check each other.
  private readonly frameStats = new Map<
    string,
    FrameCounterStats
  >();
  private readonly frameTiming = new Map<string, { convertMs: RollingStats }>();
  private readonly statsStartedAt = Date.now();
  // Topics the peer holds open; frames sent by this channel are gated on it.
  private readonly frameInterest = new Set<string>();
  private readonly frameInterestListeners = new Set<(t: string, interested: boolean) => void>();
  // Local readers per topic this side holds open on the peer.
  private readonly frameReaders = new Map<string, number>();

  private readonly grantedRings = new Set<string>();

  constructor(
    private readonly endpoint: Endpoint,
    private readonly meter?: ControlMeter,
    private readonly grant?: (ring: string) => void,
  ) {
    endpoint.onMessage((msg) => this.dispatch(msg));
  }

  /** Lets the peer's window read this ring. Its surface worker opens no other. */
  grantRing(name: string): void {
    if (this.grantedRings.has(name)) return;
    this.grantedRings.add(name);
    this.grant?.(name);
  }

  private reply(method: string, response: Res): void {
    this.meter?.record("out", method, response);
    this.endpoint.post(response);
  }

  /** Hold a frame topic open on the peer; the returned release drops this
   *  reader, and the last release withdraws the interest. */
  declareFrameInterest(topic: string): () => void {
    const readers = this.frameReaders.get(topic) ?? 0;
    this.frameReaders.set(topic, readers + 1);
    if (readers === 0) this.endpoint.post({ k: "finterest", t: topic, on: true });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.frameReaders.get(topic) ?? 1) - 1;
      if (left > 0) return void this.frameReaders.set(topic, left);
      this.frameReaders.delete(topic);
      if (!this.closed) this.endpoint.post({ k: "finterest", t: topic, on: false });
    };
  }

  /** Whether the peer has declared interest in this frame topic. A
   *  session should skip `sendFrame` entirely for uninterested channels —
   *  not just to save bandwidth, but to keep `stats()` honest ("sent" means
   *  "sent to someone who asked for it"). */
  hasFrameInterest(topic: string): boolean {
    return this.frameInterest.has(topic);
  }

  /** Every interest change the peer makes, for any topic. Returns an unsubscribe. */
  onFrameInterest(fn: (topic: string, interested: boolean) => void): () => void {
    this.frameInterestListeners.add(fn);
    return () => this.frameInterestListeners.delete(fn);
  }

  /** Per-topic frame counters since the last read — offered (every
   *  `sendFrame` call), sent (actually posted on the wire), coalesced (an
   *  earlier offer overwritten by a newer one before it could be sent), and
   *  bytes sent. */
  stats(topic: string): FrameCounterStats {
    return this.frameStats.get(topic) ?? { offered: 0, sent: 0, coalesced: 0, bytes: 0 };
  }

  /** Every topic this channel has recorded stats for — `Hub.perfSnapshot`
   *  aggregates these across every connection. */
  allFrameStats(now = Date.now()): Record<string, FrameTopicStats> {
    const out: Record<string, FrameTopicStats> = {};
    for (const [topic, counters] of this.frameStats) {
      const window = snapshotWindow(this.statsStartedAt, now);
      out[topic] = {
        ...counters,
        window,
        rates: {
          offeredPerSec: ratePerSec(counters.offered, window),
          sentPerSec: ratePerSec(counters.sent, window),
          coalescedPerSec: ratePerSec(counters.coalesced, window),
          bytesPerSec: ratePerSec(counters.bytes, window),
        },
        timing: {
          convertMs: this.timingSnapshot(topic, "convertMs"),
        },
      };
    }
    return out;
  }

  private touchStats(topic: string): {
    offered: number;
    sent: number;
    coalesced: number;
    bytes: number;
  } {
    let s = this.frameStats.get(topic);
    if (!s) this.frameStats.set(topic, (s = { offered: 0, sent: 0, coalesced: 0, bytes: 0 }));
    return s;
  }

  private timing(topic: string): { convertMs: RollingStats } {
    let s = this.frameTiming.get(topic);
    if (!s) this.frameTiming.set(topic, (s = { convertMs: new RollingStats(0.9, 2, "ms") }));
    return s;
  }

  private timingSnapshot(
    topic: string,
    key: keyof ReturnType<Channel["timing"]>,
  ): FrameTimingStats {
    const s = this.frameTiming.get(topic)?.[key];
    return s ? { count: s.count, mean: s.mean, max: s.max } : { count: 0, mean: 0, max: 0 };
  }

  /** Issue a request and await its response. */
  request<T = any>(method: string, params?: any): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Channel closed"));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.endpoint.post({ k: "req", id, m: method, p: params });
    });
  }

  /** Register the single handler for an incoming request method. */
  handle(method: string, fn: Handler): void {
    this.handlers.set(method, fn);
  }

  /** Subscribe to an event topic; returns an unsubscribe. */
  on(topic: string, fn: Listener): () => void {
    let set = this.listeners.get(topic);
    if (!set) this.listeners.set(topic, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  emit(topic: string, data: any): void {
    this.meter?.record("out", topic, data);
    this.endpoint.post({ k: "evt", t: topic, d: data });
  }

  /** Subscribe to a frame topic; returns an unsubscribe. */
  onFrame(topic: string, fn: FrameListener): () => void {
    let set = this.frameListeners.get(topic);
    if (!set) this.frameListeners.set(topic, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  sendFrame(topic: string, payload: FramePayload): void {
    const stats = this.touchStats(topic);
    stats.offered++;
    const seq = (this.frameSeq.get(topic) ?? 0) + 1;
    this.frameSeq.set(topic, seq);
    const stamped = withFrameMeta(payload, { tCapture: Date.now() }, payload.meta, {
      seq,
    });
    if (typeof stamped.meta?.convertMs === "number")
      this.timing(topic).convertMs.push(stamped.meta.convertMs);
    // Never queue frames toward a slow receiver: hold one in flight per topic
    // and keep only the latest while we wait for its ack (lossy, latest-wins).
    if (this.frameInflight.has(topic)) {
      // An existing pending frame, if any, is discarded (never sent) in favor
      // of this newer one — that's exactly "coalesced away."
      if (this.framePending.has(topic)) stats.coalesced++;
      this.framePending.set(topic, stamped);
      return;
    }
    this.frameInflight.add(topic);
    this.postFrame(topic, stamped);
  }

  /** Stamp `tPublish` at the actual wire-send instant (not at `sendFrame`
   *  call time — a coalesced frame sits in `framePending` first) and post. */
  private postFrame(topic: string, payload: FramePayload): void {
    payload.meta!.tPublish = Date.now();
    if (payload.shm) this.grantRing(payload.shm.seg);
    const stats = this.touchStats(topic);
    stats.sent++;
    stats.bytes += payload.data?.byteLength ?? 0;
    const transfer = payload.data ? [payload.data] : [];
    this.endpoint.post({ k: "frame", t: topic, f: payload }, transfer);
  }

  /** An ack arrived: flush the deferred latest frame, or clear the gate. */
  private onFrameAck(topic: string): void {
    const pending = this.framePending.get(topic);
    if (pending) {
      this.framePending.delete(topic);
      this.postFrame(topic, pending);
    } else {
      this.frameInflight.delete(topic);
    }
  }

  close(): void {
    this.closed = true;
    this.frameInflight.clear();
    this.framePending.clear();
    // Reject in-flight requests instead of leaving callers hanging forever —
    // without this, a dead orchestrator (crash/restart) strands every pending
    // `call()` (e.g. one awaited inside a suspense-mounted module).
    for (const p of this.pending.values())
      p.reject(new Error("Channel closed"));
    this.pending.clear();
    this.endpoint.close?.();
  }

  private async dispatch(msg: Wire): Promise<void> {
    switch (msg.k) {
      case "req": {
        this.meter?.record("in", msg.m, msg.p);
        const fn = this.handlers.get(msg.m);
        if (!fn) {
          this.reply(msg.m, {
            k: "res",
            id: msg.id,
            ok: false,
            e: `No handler for "${msg.m}"`,
          });
          return;
        }
        try {
          const v = await fn(msg.p);
          this.reply(msg.m, { k: "res", id: msg.id, ok: true, v });
        } catch (e) {
          this.reply(msg.m, {
            k: "res",
            id: msg.id,
            ok: false,
            e: e instanceof Error ? e.message : String(e),
            c: errorCode(e),
          });
        }
        return;
      }
      case "res": {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.v);
        else p.reject(Object.assign(new Error(msg.e), msg.c && { code: msg.c }));
        return;
      }
      case "evt": {
        this.meter?.record("in", msg.t, msg.d);
        this.listeners.get(msg.t)?.forEach((fn) => fn(msg.d));
        return;
      }
      case "frame": {
        // Ack first so the sender can release its gate while we fan out; the
        // renderer's own rAF coalescing throttles actual display work.
        this.endpoint.post({ k: "fack", t: msg.t });
        this.frameListeners.get(msg.t)?.forEach((fn) => fn(msg.f));
        return;
      }
      case "fack": {
        this.onFrameAck(msg.t);
        return;
      }
      case "finterest": {
        if (msg.on === this.frameInterest.has(msg.t)) return;
        if (msg.on) this.frameInterest.add(msg.t);
        else this.frameInterest.delete(msg.t);
        for (const fn of this.frameInterestListeners) fn(msg.t, msg.on);
        return;
      }
    }
  }
}

// --- Topic helpers (shared so both ends agree on the wire strings) -------

/** Per-session status snapshot. `error` is the current user-visible failure
 *  (e.g. a failed activation / camera contention), or null when healthy.
 *  `progress` is the session's in-flight activation step list, or null when no
 *  activation is in flight — additive, so seeded to new subscribers exactly
 *  like `error` (see `ServerSession.progressMonitor`).
 *  `reopen`: its opening failed and can be run again (`topic.reopen`). */
export type SessionStatus = {
  error: string | null;
  progress: ProgressItem[] | null;
  reopen?: boolean;
  /** Who alone may change a path now, by path. */
  claims?: Record<string, string>;
};

/** A renderer's state write. `edit` grows with every local edit in the window. */
export type StateWrite = { key: string; value: any; edit?: number };
/** A state value for one window; `edit` is the newest of its writes to `key` the session had seen. */
export type StatePatch = StateWrite;

export type PatchRequest = { set: Record<string, unknown>; base?: number };

/** Everything a new subscriber starts from, except credited streams. */
export type SessionSeed = {
  state: StatePatch[];
  telemetry: Record<string, unknown>;
  status: SessionStatus;
};

export const topic = {
  state: (session: string) => `st:${session}`,
  telemetry: (session: string) => `tel:${session}`,
  stream: (session: string, key: string) => `cs:${session}:${key}`,
  streamAck: (session: string, key: string) => `csack:${session}:${key}`,
  streamReset: (session: string, key: string) => `csreset:${session}:${key}`,
  /** The current values, sent once to the one subscriber that holds `scope`. */
  seed: (session: string, scope: number) => `seed:${session}:${scope}`,
  // Per-session status: the current user-visible failure, if any.
  // Seeded to every new subscriber like state/telemetry, so an activation
  // failure that happened before a window opened is still shown. Payload is a
  // `SessionStatus`.
  status: (session: string) => `sts:${session}`,
  frame: (session: string, name: string) => `fr:${session}:${name}`,
  command: (session: string, name: string) => `cmd:${session}:${name}`,
  /** A renderer's whole-field write, without an answer. */
  setState: (session: string) => `set:${session}`,
  /** A request: `{ set, base? }`, answered with a `PatchAnswer`. */
  patch: (session: string) => `patch:${session}`,
  /** A request: `{ paths }`. The operator ends the claims on them. */
  takeOver: (session: string) => `takeover:${session}`,
  // Per-session interest. Payload is either the legacy session name or
  // `{ name, passive?: boolean, scope?: number }`; passive observers receive state/telemetry
  // without counting toward session activation.
  subscribe: "__sub__",
  unsubscribe: "__unsub__",
  /** Runs a failed opening again, in the same process. Payload is the session name. */
  reopen: "__reopen__",
  // Process-wide diagnostic broadcast (not per-session — some failures, like a
  // camera-registry sink throw, have no single owning session). Payload is
  // `{ scope: string, message: string }`.
  error: "__err__",
  // Structured timing measurement broadcast — payload is a `Span`
  // (`orchestrator/diagnostics.ts`), fired live as each one is recorded so a
  // future profiler window can render a timeline without polling.
  span: "__span__",
};
