// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Renderer-side orchestrator client. Wraps the RPC Channel in Vue's reactive shape so
// modules read/write authoritative orchestrator state as if it were local: state
// (reactive mutable, set = command, tracks the server echo), telemetry (reactive
// readonly), frame(name) (readonly Ref, latest-wins, coalesced to one rAF), call(name,
// arg) (Promise). The renderer holds only echoes, so windows stay consistent for free.
// spec: docs/spec/orchestration/orchestrator-protocol.md#client

import { markReported } from "./command-failure";
import { sameValue, type PatchAnswer, type PatchSet } from "./state-patch";
import { assignment, stateWriter } from "./state-writes";
import {
  computed,
  customRef,
  onScopeDispose,
  reactive,
  readonly,
  shallowRef,
  toValue,
  watch,
  type MaybeRefOrGetter,
  type Ref,
  type WritableComputedRef,
} from "vue";
import type { Size } from "core/Geometry";
import type { Mat } from "core/Vision";
import { RollingStats, startLoopLagProbe } from "@lib/util/rolling";
import { inspectorMode } from "@lib/util/perf";
import type { PaneSource } from "@lib/projection/descriptor";
import {
  Channel,
  topic,
  type CommandsOf,
  type Contract,
  type CreditedStream,
  type Endpoint,
  type FramePayload,
  type FrameMeta,
  type FrameOf,
  type FrameTimingStats,
  type SessionSeed,
  type SessionStatus,
  type SessionSubscription,
  type StateOf,
  type StatePatch,
  type TelemetryOf,
} from "./protocol.js";
import { surface, type FrameFeed, type HeldFrames } from "@lib/surface/client.js";
import type { RingSpec } from "@lib/surface/protocol.js";
import type { PictureFormat } from "@lib/surface/stages.js";
import { pageShown, useDisplayRate } from "./display-rate.js";
import { createShmClient } from "./shm-client.js";
import { pipes, type PipeHandle } from "./pipe-contract.js";
import { formatCounterRate, formatSampleStats } from "./stats.js";
import { controller } from "./contracts.js";
import type { Span } from "./contracts.js";
import {
  PID_OVERRIDE_KEYS,
  type PidOverrideCommand,
  type PidOverrideState,
} from "./pid-override-contract.js";

/** Rebuild the Mat shape (`FrameView`/vision ops expect) from a frame payload.
 *  The view is LENGTH-BOUNDED to the payload's shape — pool buffers are sized
 *  to the pipe's max footprint (slot bytes), so `p.data` may be larger
 *  than the active frame; a whole-buffer view would fail `new ImageData`'s
 *  exact-length check downstream. */
export function payloadToMat(p: FramePayload | null): Mat<Uint8Array> | null {
  if (!p?.data) return null;
  const [h = 0, w = 0] = p.shape;
  const bytes = h * w * p.channels;
  return Object.assign(
    new Uint8Array(p.data, 0, Math.min(bytes, p.data.byteLength)),
    {
      shape: p.shape,
      channels: p.channels,
    },
  ) as unknown as Mat<Uint8Array>;
}

// Renderer SHM transfer pool — the ping-pong buffer pool, port handshake,
// timeout, and message protocol with the surface worker live in their own module.
// Module-scope singleton: one pool per renderer window (the display path calls
// `shm.read()` in the frame flush and `shm.release()` when a materialized
// frame is displaced).
const shm = createShmClient(() => surface.readPort());
surface.onTrouble((message) => reportToTray("Pictures", message));

/** Observe-only snapshot of the renderer SHM transfer pool: read
 *  outcomes (ok/null/timeout/error), buffer pool alloc/reuse, in-flight
 *  count, and round-trip latency. Read by the StreamView SHM OSD and folded
 *  into `dumpPerfSnapshot` under `renderer.shmReads`. Meters observe only —
 *  reading this never affects the read path. */
export function shmReadStats(): ReturnType<ReturnType<typeof createShmClient>["stats"]> {
  return shm.stats();
}

function domEndpoint(port: MessagePort): Endpoint {
  return {
    post: (data, transfer) => port.postMessage(data, transfer ?? []),
    onMessage: (cb) => {
      port.onmessage = (e) => cb(e.data);
    },
    close: () => port.close(),
  };
}

// ---- Renderer error tray ---------------------------------------------------
// Process-wide diagnostics (`topic.error`), fire-and-forget command rejections,
// and orchestrator-side `report()`s land in a bounded, dismissible ring the
// `ErrorTray.vue` chrome renders (otherwise they dead-end at `console.error`,
// invisible in a packaged app). Reactive + module-scope singleton (one tray
// per renderer window), same pattern as `orchestratorSpans` below.
export type ErrorReport = {
  scope: string;
  message: string;
  /** "error" = a failure EVENT (danger identity; rows coalesce on exact
   *  scope+message). "warning" = a degraded STATE (warn identity; ONE row per
   *  scope whose message tracks the latest report — a flapping condition,
   *  e.g. trigger-sync retrying with varying reasons, updates in place
   *  instead of flooding the ring). */
  level: "error" | "warning";
  /** Coalescing count (retry storms don't flood). */
  count: number;
  /** First + most-recent occurrence (`Date.now()`). */
  firstAt: number;
  lastAt: number;
};
const ERROR_TRAY_CAPACITY = 50;
/** Newest-first ring of recent error reports. Read by `ErrorTray.vue`. */
export const errorTray = reactive<ErrorReport[]>([]);

/** Push a report into the tray, coalescing an exact scope+message repeat into a
 *  count bump (moved to the front) so a retrying failure counts up instead of
 *  spamming the ring. Bounded to `ERROR_TRAY_CAPACITY`. */
export function reportToTray(
  scope: string,
  message: string,
  level: ErrorReport["level"] = "error",
): void {
  const at = Date.now();
  // Warnings coalesce by SCOPE (state — the message updates in place); errors
  // coalesce on the exact scope+message (events). See `ErrorReport.level`.
  const existing = errorTray.findIndex((r) =>
    level === "warning"
      ? r.scope === scope && r.level === "warning"
      : r.scope === scope && r.message === message && r.level === "error",
  );
  if (existing >= 0) {
    const [r] = errorTray.splice(existing, 1);
    r.message = message;
    r.count++;
    r.lastAt = at;
    errorTray.unshift(r);
    return;
  }
  errorTray.unshift({ scope, message, level, count: 1, firstAt: at, lastAt: at });
  if (errorTray.length > ERROR_TRAY_CAPACITY) errorTray.pop();
}

/** Remove one report from the tray (the `×` on a row). */
export function dismissError(report: ErrorReport): void {
  const i = errorTray.indexOf(report);
  if (i >= 0) errorTray.splice(i, 1);
}

/** Clear the whole tray (the header "Clear" action). */
export function clearErrors(): void {
  errorTray.splice(0);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let channel: Promise<Channel> | null = null;

// Live boot/activation/connect timing feed — bounded ring, module-scope
// singleton like `rendererLoopLag` below, so a profiler window can render a
// timeline without polling `perfSnapshot`.
const SPAN_RING_CAPACITY = 200;
export const orchestratorSpans: Span[] = [];

/** Connect to the orchestrator (idempotent). Main brokers a `MessagePort`
 *  pair; `preload.ts` receives the renderer's port over IPC and hands it off
 *  via `window.postMessage` (a bridge function call can't carry a live port —
 *  structured-clone limits on the bridge itself), so this listens on the DOM
 *  `message` event rather than `ipcRenderer` directly. */
export function connect(): Promise<Channel> {
  return (channel ??= new Promise<Channel>((resolve) => {
    function onPort(e: MessageEvent) {
      if (e.data !== "orchestrator:port") return;
      window.removeEventListener("message", onPort);
      const port = e.ports[0];
      port.start();
      const ch = new Channel(domEndpoint(port));
      // Process-wide diagnostics (e.g. a camera-registry sink throw with no
      // single owning session, a recorder finalize truncation, capture-worker
      // death) — surface to the console AND the dismissible error tray so the
      // report doesn't dead-end in a packaged app.
      ch.on(
        topic.error,
        ({ scope, message, level }: { scope: string; message: string; level?: ErrorReport["level"] }) => {
          if (level === "warning") console.warn(`[orchestrator:${scope}]`, message);
          else console.error(`[orchestrator:${scope}]`, message);
          reportToTray(scope, message, level ?? "error");
        },
      );
      ch.on(topic.span, (s: Span) => {
        orchestratorSpans.push(s);
        if (orchestratorSpans.length > SPAN_RING_CAPACITY) orchestratorSpans.shift();
      });
      resolve(ch);
    }
    window.addEventListener("message", onPort);
    // Main owns the process and sees its exit, which a closed port does not show reliably.
    // Closing the channel rejects every request that still waits for an answer.
    window.foveaBridge.onOrchestratorDown((report) => {
      orchestratorDown.value = report;
      void channel?.then((ch) => ch.close());
    });
    window.foveaBridge.connectOrchestrator();
  }));
}

/** Why the orchestrator process went down, delivered on the `orchestrator:down`
 *  push. `clean` = it acked a
 *  graceful quiesce before exit; `killed` = main terminated it (quit / hung-
 *  quiesce timeout) without an ack; `crash` = it died unexpectedly (native
 *  fault, signal, OOM). The clean/crash decision is ACK-based on main's side —
 *  never exit-code guessing. */
export type OrchestratorDownReason = "clean" | "killed" | "crash";
export type OrchestratorDownReport = {
  reason: OrchestratorDownReason;
  /** Process exit code, or null for a signal/unknown death. INFORMATIONAL only
   *  (shown in the crash banner) — never the clean/crash discriminator. */
  code: number | null;
  message?: string;
  // ---- Crash diagnostics. Present only on a NON-clean exit; main flushes
  // the instance's stdout/stderr ring to a file and enriches the report before
  // it reaches the window. All optional — a `clean` report never carries them.
  /** Absolute path to the flushed per-instance stdout/stderr ring buffer
   *  (`<userData>/crash-logs/<instanceId>-<timestamp>.log`). */
  logPath?: string;
  /** Tail (~30 lines) of that ring, inlined so the crash banner needn't read
   *  the file to show recent output. Oldest → newest. */
  lastLines?: string[];
  /** Absolute path to a native minidump captured by Electron's crashReporter
   *  for this instance's process, if one landed after it forked
   *  (`<userData>/crash-dumps/…/*.dmp`). Best-effort — a minidump may not be
   *  flushed by the time the exit is observed. */
  dumpPath?: string;
};

/** Reactive last-seen orchestrator-down report for THIS window, or null while
 *  the orchestrator is up. The crash surface (`CrashReport.vue`) renders off
 *  it. Owner-scoping: set ONLY when this window actually held an
 *  orchestrator channel, so a window never associated with the dead task
 *  ignores the broadcast. A `clean` report is recorded but the surface hides
 *  it (a graceful shutdown is not a user-facing failure). */
export const orchestratorDown = shallowRef<OrchestratorDownReport | null>(null);

// Renderer-side event-loop lag probe — started once at module load, module-scope
// singleton so every `StreamView` inspector overlay reads the same numbers
// instead of each starting its own timer. Read directly (not via a Vue ref)
// by `StreamView`'s inspector `computed`, which already re-runs at frame
// rate off `props.payload` — no extra reactivity plumbing needed, and this
// stays out of Vue on principle (`@lib/util/rolling.ts`, not `perf.ts`).
export const rendererLoopLag = startLoopLagProbe();

const rendererFrameTimings = new Map<
  string,
  { ipcLatencyMs: RollingStats; displayDelayMs: RollingStats }
>();

function timing(topic: string) {
  let s = rendererFrameTimings.get(topic);
  if (!s) {
    s = {
      ipcLatencyMs: new RollingStats(0.7, 1, "ms"),
      displayDelayMs: new RollingStats(0.7, 1, "ms"),
    };
    rendererFrameTimings.set(topic, s);
  }
  return s;
}

function timingSnapshot(s: RollingStats | undefined): FrameTimingStats {
  return s ? { count: s.count, mean: s.mean, max: s.max } : { count: 0, mean: 0, max: 0 };
}

export function rendererFrameTimingSnapshot(): Record<
  string,
  { ipcLatencyMs: FrameTimingStats; displayDelayMs: FrameTimingStats }
> {
  return Object.fromEntries(
    [...rendererFrameTimings].map(([topic, s]) => [
      topic,
      {
        ipcLatencyMs: timingSnapshot(s.ipcLatencyMs),
        displayDelayMs: timingSnapshot(s.displayDelayMs),
      },
    ]),
  );
}

function shmReadSummary(stats = shmReadStats()): Record<string, string> {
  return {
    reads: formatCounterRate(stats.rates.reads),
    nulls: formatCounterRate(stats.rates.nulls),
    timeouts: formatCounterRate(stats.rates.timeouts),
    errors: formatCounterRate(stats.rates.errors),
    allocations: formatCounterRate(stats.rates.allocations),
    poolHits: formatCounterRate(stats.rates.poolHits),
    latencyMs: formatSampleStats(stats.latencyMs),
  };
}

// Perf snapshot dump — Ctrl+Alt+Shift+S while inspector mode is on (see
// `inspectorMode` in `@lib/util/perf.ts`) fetches `system.perfSnapshot`,
// merges in this renderer's own loop lag, and writes it under the app data
// dir. Gated on inspector mode so it's not a stray global shortcut most of
// the time; pick something else if this collides on your platform.
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => {
    if (!inspectorMode.value) return;
    if (e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey && e.key.toLowerCase() === "s") {
      void dumpPerfSnapshot();
    }
  });
}

/** Fetch `system.perfSnapshot`, merge in this window's own render loop lag,
 *  and write it under the app data dir. Exported so the profiler window's
 *  export button can trigger the same dump the keybind does. */
export async function dumpPerfSnapshot(): Promise<string> {
  const ch = await connect();
  const snapshot = await ch.request<Record<string, unknown>>(
    topic.command("system", "perfSnapshot"),
    undefined,
  );
  const shmReads = shmReadStats();
  const merged = {
    ...snapshot,
    renderer: {
      loopLag: { mean: rendererLoopLag.stats.mean, max: rendererLoopLag.stats.max },
      frames: rendererFrameTimingSnapshot(),
      shmReads,
      shmReadSummary: shmReadSummary(shmReads),
    },
  };
  const file = await window.foveaBridge.writePerfSnapshot(JSON.stringify(merged, null, 2));
  console.log(`[perf] snapshot written to ${file}`);
  return file;
}

/** A frame with its pixels on this thread: the wire `FramePayload` plus the stream address,
 *  stamped CLIENT-SIDE at the two ref chokepoints (`useSession().frame()`,
 *  `usePipeView()`). The wire types stay transport-only; `source` never
 *  crosses a process boundary. Carrying the address on the displayed payload is what
 *  makes `StreamView`'s projection button implicit — any surface bound to one
 *  of these refs is projectable with zero extra wiring. */
export type StreamPayload = FramePayload & { source?: PaneSource };

/** What `useSession().frame(name)` returns: the reactive `payload` ref (each
 *  displayed payload carries its client-stamped `source` address). */
export type FrameRef = {
  payload: Readonly<Ref<StreamPayload | null>>;
};

export type { FrameFeed, HeldFrames };

export type Session<C extends Contract> = {
  /** Reactive, mutable — read/write as plain properties (`state.foo`). Writing
   *  commands the orchestrator (setState); the value updates optimistically
   *  and reconciles against the server echo. */
  state: StateOf<C>;
  /** Reactive, readonly — read as plain properties (`telemetry.foo`). */
  telemetry: Readonly<TelemetryOf<C>>;
  /** Reactive, readonly — the current session status: `error` (the user-visible
   *  failure, or null) and `progress` (the in-flight activation step list,
   *  or null). Seeded on subscribe and updated live;
   *  additive, so modules opt in to showing it. */
  status: Readonly<SessionStatus>;
  // `string & {}` keeps autocomplete for the contract's static frame names while
  // still allowing dynamic channels (e.g. one per camera serial).
  frame(name: FrameOf<C> | (string & {})): FrameRef;
  /** The same channel for `StreamView`: the window's frame surface reads and
   *  draws it, and no pixel reaches this thread. */
  view(name: FrameOf<C> | (string & {})): Readonly<Ref<FrameFeed | null>>;
  call<K extends keyof CommandsOf<C>>(
    name: K,
    arg: CommandsOf<C>[K]["arg"],
    options?: CallOptions,
  ): Promise<CommandsOf<C>[K]["ret"]>;
  /** Sets single values by path, `{ "tuning.pan": 0.2 }`, and answers with what is in force. */
  patch(set: PatchSet<StateOf<C>>): Promise<PatchAnswer>;
  /** Ends every claim on these paths (`status.claims`). */
  takeOver(paths: readonly string[]): Promise<void>;
};

export type CallOptions = {
  /** Fault codes that are an outcome of this call, not an error for the tray. It still rejects. */
  expected?: readonly string[];
};

export function useFrames<C extends Contract, K extends string>(
  session: Session<C>,
  names: readonly K[],
): Record<K, FrameRef> {
  const frames = {} as Record<K, FrameRef>;
  for (const name of names) frames[name] = session.frame(name);
  return frames;
}

/** Follows a connected pipe: `show(null)` once its producer has closed the ring. */
type PipeFollower<T> = (
  handle: PipeHandle,
  address: PaneSource,
  show: (value: T | null) => void,
  failing: (reads: number, error: unknown) => void,
) => { stop(): void };

const PICTURES: Partial<Record<string, PictureFormat>> = { "U8x1": "gray8", "U8x3": "rgb8", "U8x4": "rgba8", "F32x1": "f32" };

/** A ring the window's frame surface reads and draws; the page learns its frame size only. */
function openFeed(
  ring: Omit<RingSpec, "format">,
  { dtype = "U8", channels }: { dtype?: string; channels: number },
  source: PaneSource,
  show: (feed: FrameFeed | null) => void,
  failing: (reads: number, error: unknown) => void,
) {
  const format = PICTURES[`${dtype}x${channels}`];
  if (!format) {
    failing(1, new Error(`${dtype} frames of ${channels} channels cannot be shown`));
    return { stop() {} };
  }
  const opened = surface.openRing({ ...ring, format }, {
    frame: (width, height) => show({ source, ring: opened.source, shape: [height, width], channels }),
    closed: () => show(null),
    failing,
  });
  return { stop: opened.close };
}

const followFeed: PipeFollower<FrameFeed> = ({ shmName, spec }, address, show, failing) =>
  openFeed({ shmName, bytes: spec.maxBytes ?? spec.bytesPerFrame, width: spec.width, height: spec.height }, spec, address, show, failing);

/** A pipe's picture for `StreamView`: drawn by the window's frame surface at the
 *  display's rate, without a pixel on this thread. Null until its first frame. */
export function usePipeView(
  pipeId: MaybeRefOrGetter<string | null | undefined>,
): Readonly<Ref<FrameFeed | null>> {
  return bindPipe(pipeId, followFeed, useDisplayRate());
}

/** Every frame of a pipe, kept by the surface worker for the page to show or measure:
 *  `each` hears of a frame, never its pixels. `mosaic` is the picture size of a pipe of
 *  packed raw samples; `rate` takes the display's rate instead of every frame. */
export function usePipeHeld(
  pipeId: MaybeRefOrGetter<string | null | undefined>,
  { keep, mosaic, rate }: { keep: number; mosaic?: () => Size | null | undefined; rate?: boolean },
  each: (held: HeldFrames, width: number, height: number, meta: FrameMeta, mosaic: boolean) => void,
): void {
  bindPipe<HeldFrames>(pipeId, ({ shmName, spec }, _address, show, failing) => {
    const size = mosaic?.();
    const format = size ? "bayer12p" : PICTURES[`${spec.dtype}x${spec.channels}`];
    if (!format) {
      failing(1, new Error(`${spec.dtype} frames of ${spec.channels} channels cannot be held`));
      return { stop() {} };
    }
    const { width, height } = size ?? spec;
    const held = surface.openHeld({ shmName, bytes: spec.maxBytes ?? spec.bytesPerFrame, width, height, format }, keep, {
      held(w, h, meta) {
        show(held);
        each(held, w, h, meta, !!size);
      },
      closed: () => show(null),
      failing,
    });
    return { stop: held.close };
  }, rate ? useDisplayRate() : undefined);
}

/** How long a replaced or closed pipe's last value stands in for its successor's first. */
const SUCCESSOR_MS = 1000;

/**
 * Follow an advertised pipe: discovered in the `pipes` session's state, connected
 * at `rate`, connected anew when its epoch changes, and null once it is gone. A
 * replaced pipe shows its last value until its successor has one. With a `rate`,
 * a window nobody can see keeps its last value and leaves the pipe.
 */
function bindPipe<T>(
  pipeId: MaybeRefOrGetter<string | null | undefined>,
  follow: PipeFollower<T>,
  rate?: Readonly<Ref<number | undefined>>,
): Readonly<Ref<T | null>> {
  const session = useSession(pipes, "pipes");
  const value = shallowRef<T | null>(null);
  type Held = { handle: PipeHandle; maxHz?: number };
  /** `opened` is the epoch of the ring being read. */
  type Bound = { id: string; epoch: number; opened?: number; held?: Held; stop?: () => void; over?: boolean; grace?: ReturnType<typeof setTimeout> };
  let bound: Bound | null = null;
  /** Still shown while `bound`, its successor, has nothing yet. */
  let previous: Bound | null = null;

  // `session.call` routes a failed disconnect (a dead channel) to the error
  // tray; the epoch keeps a late release off a re-advertised successor.
  const release = ({ handle, maxHz }: Held) =>
    void session.call("disconnectPipe", { pipeId: handle.pipeId, epoch: handle.epoch, maxHz });

  function end(b: Bound | null): void {
    if (!b || b.over) return;
    b.over = true;
    clearTimeout(b.grace);
    b.stop?.();
    if (b.held) release(b.held);
  }

  function clear(): void {
    end(previous);
    end(bound);
    previous = bound = null;
    value.value = null;
  }

  /** Frames per second to ask for: all of them (undefined), or none (null). */
  const wanted = () => (rate ? (pageShown.value && rate.value) || null : undefined);

  // Connects at the new rate before leaving the old one, so the producer never
  // parks. A pipe gone between discovery and connect comes back as a new epoch.
  async function demand(b: Bound): Promise<void> {
    const maxHz = wanted();
    if (b.held ? b.held.maxHz === maxHz : maxHz === null) return;
    const left = b.held;
    if (maxHz === null) b.held = undefined;
    else {
      const handle = await session.call("connectPipe", { pipeId: b.id, maxHz }).catch(() => null);
      if (!handle) return;
      if (b.over || wanted() !== maxHz || b.held !== left || (b.opened ?? handle.epoch) !== handle.epoch) return release({ handle, maxHz });
      b.held = { handle, maxHz };
      if (b.opened === undefined) read(b, handle);
    }
    if (left) release(left);
  }
  if (rate) watch(wanted, () => { if (bound) void demand(bound); });

  function read(b: Bound, handle: PipeHandle): void {
    b.opened = handle.epoch;
    b.stop = follow(
      handle,
      { kind: "pipe", id: b.id },
      (next) => {
        if (b.over) return;
        if (next === null) {
          b.grace ??= setTimeout(() => { if (bound === b) value.value = null; }, SUCCESSOR_MS);
          return;
        }
        value.value = next;
        end(previous);
        previous = null;
      },
      (reads, error) => reportToTray("pipe", `${b.id}: ${reads} consecutive read failures — ${errMessage(error)}`),
    ).stop;
  }

  // Watch a primitive `id#epoch` key so the effect fires only on a real change
  // (a new pipe, a switched selection, or an epoch bump), not every state push.
  let current: string | null = null;
  watch(
    () => {
      const id = toValue(pipeId);
      const advert = id ? session.state.pipes[id] : undefined;
      if (rate && !rate.value) return null;
      if (rate && !pageShown.value) return current;
      return id && advert ? `${id}#${advert.epoch}` : null;
    },
    (key) => {
      current = key;
      if (!key) return clear();
      const hash = key.lastIndexOf("#");
      const id = key.slice(0, hash);
      const epoch = Number(key.slice(hash + 1));
      if (bound?.id === id && bound.epoch === epoch) return; // already bound
      if (bound?.id === id && value.value) {
        if (previous) end(bound);
        else {
          const replaced = (previous = bound);
          clearTimeout(replaced.grace);
          replaced.grace = setTimeout(() => {
            end(replaced);
            previous = null;
            value.value = null;
          }, SUCCESSOR_MS);
        }
      } else clear();
      void demand((bound = { id, epoch }));
    },
    { immediate: true },
  );

  onScopeDispose(clear);
  return readonly(value) as Readonly<Ref<T | null>>;
}

function readSource<T>(source: Ref<T> | (() => T)): T {
  return typeof source === "function" ? source() : source.value;
}

export function bindField<
  C extends Contract,
  T extends Record<string, any>,
  K extends keyof T,
  Cmd extends keyof CommandsOf<C>,
>(
  session: Session<C>,
  source: Ref<T | undefined> | (() => T | undefined),
  key: K,
  cmd: Cmd,
  arg: (key: K, value: T[K]) => CommandsOf<C>[Cmd]["arg"],
  fallback: T[K],
): WritableComputedRef<T[K]>;
export function bindField<
  C extends Contract,
  T extends Record<string, any>,
  K extends keyof T,
  Cmd extends keyof CommandsOf<C>,
>(
  session: Session<C>,
  source: Ref<T | undefined> | (() => T | undefined),
  key: K,
  cmd: Cmd,
  arg: (key: K, value: T[K]) => CommandsOf<C>[Cmd]["arg"],
): WritableComputedRef<T[K] | undefined>;
export function bindField<
  C extends Contract,
  T extends Record<string, any>,
  K extends keyof T,
  Cmd extends keyof CommandsOf<C>,
>(
  session: Session<C>,
  source: Ref<T | undefined> | (() => T | undefined),
  key: K,
  cmd: Cmd,
  arg: (key: K, value: T[K]) => CommandsOf<C>[Cmd]["arg"],
  fallback?: T[K],
): WritableComputedRef<T[K] | undefined> {
  return computed<T[K] | undefined>({
    get: () => readSource(source)?.[key] ?? fallback,
    set: (value) => {
      void session.call(cmd, arg(key, value as T[K]));
    },
  });
}

type StreamListener = (value: any) => void;
type OpenStream = { latest: any; listeners: Set<StreamListener>; close(): void };
const openStreams = new WeakMap<Channel, Map<string, OpenStream>>();

/** Once this window has shown what it has now; one it does not show takes 10 a second. */
function displayed(then: () => void): void {
  if (pageShown.value && typeof requestAnimationFrame === "function") requestAnimationFrame(then);
  else setTimeout(then, typeof document === "undefined" ? 0 : 100);
}

/** Hold a credited telemetry stream open on `channel` while any view listens. */
function observeStream(
  channel: Channel, session: string, key: string, codec: CreditedStream, empty: object, listener: StreamListener,
): () => void {
  let streams = openStreams.get(channel);
  if (!streams) openStreams.set(channel, streams = new Map());
  const t = topic.stream(session, key);
  let stream = streams.get(t);
  if (!stream) {
    let merge = codec.merger();
    const current: OpenStream = { latest: empty, listeners: new Set(), close: () => {} };
    const notify = () => {
      for (const fn of current.listeners) {
        try { fn(current.latest); }
        catch (error) { reportToTray(session, `${key} listener failed: ${errMessage(error)}`); }
      }
    };
    const offReset = channel.on(topic.streamReset(session, key), () => {
      current.latest = empty;
      merge = codec.merger();
      notify();
    });
    const offData = channel.on(t, ({ id, wire }: { id: number; wire: unknown }) => {
      let reseed = false;
      try {
        current.latest = merge(current.latest, wire);
        notify();
      } catch (error) {
        reseed = true;
        reportToTray(session, `${key} decode failed: ${errMessage(error)}`);
      } finally {
        displayed(() => channel.emit(topic.streamAck(session, key), { id, ...(reseed && { reseed: true }) }));
      }
    });
    const release = channel.declareFrameInterest(t);
    current.close = () => {
      release();
      offData();
      offReset();
      streams!.delete(t);
    };
    streams.set(t, stream = current);
  }
  const open = stream;
  listener(open.latest);
  open.listeners.add(listener);
  return () => {
    open.listeners.delete(listener);
    if (!open.listeners.size) open.close();
  };
}

let nextSessionScope = 0;
/** `onSeed` gets the values current when the session took this subscription. */
function useSessionConnection(name: string, onSeed: (seed: SessionSeed) => void) {
  const ready = connect();
  const scope = ++nextSessionScope;
  const subscription: SessionSubscription = { name, scope };
  const disposers: (() => void)[] = [];
  let disposed = false;
  const track = (attach: (ch: Channel) => () => void) => {
    void ready.then(ch => {
      if (disposed) return;
      const detach = attach(ch);
      if (disposed) detach();
      else disposers.push(detach);
    });
  };
  track(ch => ch.on(topic.seed(name, scope), onSeed));
  track(ch => {
    ch.emit(topic.subscribe, subscription);
    return () => ch.emit(topic.unsubscribe, subscription);
  });
  onScopeDispose(() => {
    disposed = true;
    for (const dispose of disposers.splice(0)) dispose();
  });
  return { ready, track, disposers };
}

/**
 * Bind a typed session — `state`/`telemetry` mirror the same shape the server
 * `ServerSession` exposes, so a module reads `session.state.verge`
 * directly instead of `session.state("verge").value`. It observes: the session opens and
 * closes with the visit, not with its views. Ends with the current effect scope.
 */
export function useSession<C extends Contract>(
  contract: C,
  name: string,
): Session<C> {
  const frameRefs = new Map<string, FrameRef>();
  const applyState = new Map<string, (patch: StatePatch) => void>();
  const { ready, track, disposers } = useSessionConnection(name, (seed) => {
    for (const patch of seed.state) applyState.get(patch.key)?.(patch);
    applyTelemetry(seed.telemetry);
    applyStatus(seed.status);
  });

  // State: one customRef per contract key, merged into a single reactive
  // object via Vue's ref-unwrapping-in-reactive-objects behavior (a ref held
  // as a property of a `reactive()` object reads/writes transparently, no
  // `.value` needed). Contract state is a small, fixed POJO, so every key is
  // wired eagerly here rather than lazily per-access.
  const stateRefs: Record<string, Ref<any>> = {};
  const answered = new Map<string, () => void>();
  const writer = stateWriter(
    (set) => ask(Object.keys(set).join(", "), topic.patch(name), { set }),
    (keys) => { for (const key of keys) answered.get(key)?.(); },
  );
  const leave = () => writer.close();
  window.addEventListener("pagehide", leave);
  onScopeDispose(() => {
    window.removeEventListener("pagehide", leave);
    leave();
  });
  for (const k of Object.keys(contract.state)) {
    /** The session's own value, and what the page shows: that with the edits not answered yet. */
    let live = (contract.state as any)[k], value = live;
    let trigger = () => {};
    const show = () => {
      const next = writer.shown(k, live);
      if (next === value || sameValue(next, value)) return;
      value = next;
      trigger();
    };
    stateRefs[k] = customRef((tr, tg) => {
      trigger = tg;
      return {
        get: () => (tr(), value),
        set: (v) => {
          const set = assignment(contract.state[k], k, value, v);
          value = v;
          tg();
          writer.write(set);
        },
      };
    });
    answered.set(k, show);
    applyState.set(k, (patch) => {
      live = patch.value;
      show();
    });
  }
  track(ch => ch.on(topic.state(name), (patch: StatePatch) => applyState.get(patch.key)?.(patch)));
  const state = reactive(stateRefs) as unknown as StateOf<C>;

  // Telemetry: same merge, readonly.
  const telemetryRefs: Record<string, Ref<any>> = {};
  for (const k of Object.keys(contract.telemetry)) {
    const r = shallowRef((contract.telemetry as any)[k]);
    telemetryRefs[k] = r;
    const codec = contract.streams?.[k];
    if (codec) track(ch => observeStream(ch, name, k, codec, (contract.telemetry as any)[k], value => { r.value = value; }));
  }
  const applyTelemetry = (patch: Record<string, unknown>): void => {
    for (const [k, r] of Object.entries(telemetryRefs))
      if (k in patch && !contract.streams?.[k]) r.value = patch[k];
  };
  track(ch => ch.on(topic.telemetry(name), applyTelemetry));
  const telemetry = readonly(reactive(telemetryRefs)) as Readonly<TelemetryOf<C>>;

  // Status: one reactive object carrying the current failure AND the in-flight
  // activation progress list, seeded on subscribe and updated live via the
  // status topic.
  const statusState = reactive<SessionStatus>({ error: null, progress: null });
  const applyStatus = (s: SessionStatus): void => void Object.assign(statusState, s);
  track(ch => ch.on(topic.status(name), applyStatus));
  const status = readonly(statusState) as Readonly<SessionStatus>;

  function frame(fname: string): FrameRef {
    const k = String(fname);
    const cached = frameRefs.get(k);
    if (cached) return cached;
    {
      const r = shallowRef<StreamPayload | null>(null);
      // The stream address is client-only — stamped onto each DISPLAYED
      // payload below (after the shm materialize), never onto the wire types.
      const address: PaneSource = { kind: "frame", session: name, frame: k };
      const fref: FrameRef = {
        payload: readonly(r) as Readonly<Ref<StreamPayload | null>>,
      };
      frameRefs.set(k, fref);
      // Coalesce bursts to one paint: keep only the latest until the next rAF.
      let latest: FramePayload | null = null;
      let scheduled = false;
      let token = 0;
      let rafId = 0; // pending flush handle — cancelled on scope dispose
      const frameTopic = topic.frame(name, k);
      const flush = () => {
        scheduled = false;
        rafId = 0;
        const pending = latest;
        latest = null;
        const myToken = ++token;
        if (!pending) {
          r.value = null;
          return;
        }
        void shm.read(pending).then((payload) => {
          if (myToken !== token) {
            shm.release(payload);
            return;
          }
          if (payload?.meta) {
            payload.meta.tDisplay = Date.now();
            if (payload.meta.tReceive !== undefined)
              timing(frameTopic).displayDelayMs.push(
                payload.meta.tDisplay - payload.meta.tReceive,
              );
          }
          const stamped: StreamPayload | null = payload;
          if (stamped) stamped.source = address;
          shm.release(r.value);
          r.value = stamped;
          if (latest && !scheduled) {
            scheduled = true;
            rafId = requestAnimationFrame(flush);
          }
        });
      };
      track(ch => {
          const release = ch.declareFrameInterest(frameTopic);
          const unlisten = ch.onFrame(frameTopic, (payload) => {
            if (payload.meta) {
              payload.meta.tReceive = Date.now();
              if (payload.meta.tPublish !== undefined)
                timing(frameTopic).ipcLatencyMs.push(
                  payload.meta.tReceive - payload.meta.tPublish,
                );
            }
            // The stream address is stamped client-side in `flush` (on the
            // DISPLAYED payload), not carried on the wire `meta`.
            latest = payload;
            if (!scheduled) {
              scheduled = true;
              rafId = requestAnimationFrame(flush);
            }
          });
          return () => {
            unlisten();
            release();
          };
      });
      // On scope dispose, RELEASE the last displayed shm buffer back to the
      // pool and CANCEL any pending flush — otherwise the final materialized
      // payload is stranded (pool `outstanding` ratchets, buckets become
      // unevictable, the hwm never decays) and an in-flight rAF could paint
      // after teardown. Bumping `token` also makes any in-flight `shm.read`
      // resolve into the release-and-drop branch instead of assigning.
      disposers.push(() => {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
        scheduled = false;
        token++;
        latest = null;
        shm.release(r.value);
        r.value = null;
      });
      return fref;
    }
  }

  const views = new Map<string, Ref<FrameFeed | null>>();
  function view(fname: string): Readonly<Ref<FrameFeed | null>> {
    const cached = views.get(fname);
    if (cached) return cached;
    const feed = shallowRef<FrameFeed | null>(null);
    views.set(fname, feed);
    const frameTopic = topic.frame(name, fname);
    const address: PaneSource = { kind: "frame", session: name, frame: fname };
    let segment = "";
    let showing: { stop(): void } | undefined, next: typeof showing;
    const stop = () => {
      showing?.stop();
      next?.stop();
      showing = next = undefined;
      segment = "";
      feed.value = null;
    };
    // A session's ring keeps its segment until its frames change size.
    const follow = ({ shm: ref, shape: [height = 0, width = 0], channels }: FramePayload) => {
      if (!ref || segment === `${ref.seg}#${ref.gen}`) return;
      segment = `${ref.seg}#${ref.gen}`;
      next?.stop();
      const opened = openFeed({ shmName: ref.seg, bytes: width * height * channels, width, height }, { channels }, address, (value) => {
        if (!value || next !== opened) return;
        showing?.stop();
        showing = next;
        next = undefined;
        feed.value = value;
      }, (_, error) => reportToTray(name, `${fname}: ${errMessage(error)}`));
      next = opened;
    };
    track((ch) => {
      const release = ch.declareFrameInterest(frameTopic);
      const unlisten = ch.onFrame(frameTopic, follow);
      return () => {
        unlisten();
        release();
      };
    });
    disposers.push(stop);
    return feed;
  }

  /** One request of the session; its rejection reaches the tray unless `expected`. */
  function ask(what: string, wire: string, arg: unknown, expected: readonly string[] = []): Promise<any> {
    const p = ready.then((ch) => ch.request(wire, arg));
    // Default rejection surface: bare `session.call()` sites would otherwise
    // drop command rejections — the "clicked and nothing happened" class.
    // Route EVERY rejection to the error tray at this ONE chokepoint.
    // DOUBLE-SURFACE semantics: the tray entry lands (unless `expected`), on a DETACHED
    // `.catch` branch, so `p` itself still rejects — a caller that adds its
    // own `.catch(...)` runs additionally (for local UI / control flow) and
    // does NOT suppress the tray. The detached branch also means
    // `void session.call(...)` never becomes an unhandled rejection.
    // `bindField`/`usePidOverride` (`void session.call`) inherit this for free.
    p.catch((err) => {
      if (expected.includes(err?.code)) return;
      markReported(err);
      reportToTray(name, `${what}: ${errMessage(err)}`);
    });
    return p;
  }

  return {
    state,
    telemetry,
    status,
    frame,
    view,
    call: (cname, arg, { expected } = {}) => {
      writer.flush();
      return ask(String(cname), topic.command(name, String(cname)), arg, expected);
    },
    patch: (set) => {
      writer.flush();
      return ask(Object.keys(set).join(", "), topic.patch(name), { set });
    },
    takeOver: (paths) => {
      writer.flush();
      return ask("Take over", topic.takeOver(name), { paths });
    },
  };
}

export function useController(): Session<typeof controller> {
  return useSession(controller, "controller");
}

/**
 * Observe a session's STATUS (`error` + spin-up `progress`) generically — no
 * typed contract, no state/telemetry plumbing — so a host shell (e.g. `AppWindow`)
 * can render the progress overlay for whatever app it hosts. Ends with the current effect scope. Reactive + readonly, same shape as
 * `useSession(...).status`.
 */
export function useSessionStatus(name: string): Readonly<SessionStatus> {
  const statusState = reactive<SessionStatus>({ error: null, progress: null });
  const apply = (s: SessionStatus): void => void Object.assign(statusState, s);
  const { track } = useSessionConnection(name, (seed) => apply(seed.status));
  track(ch => ch.on(topic.status(name), apply));
  return readonly(statusState) as Readonly<SessionStatus>;
}

/** Runs the session's failed opening again; nothing while `status.reopen` is not set. */
export function reopenSession(name: string): void {
  void connect().then(ch => ch.emit(topic.reopen, name));
}

/** The reactive PID-override proxy `usePidOverride` returns:
 *  property access, not `.value.value`. Assigning `.value` engages/updates the
 *  server slot; `.release()` (or `.value = null`) releases; `.engaged`/reading
 *  `.value` mirror the server-authoritative state. */
export type PidOverrideProxy<V> = {
  /** Get: the current server override value (null while released). Set: engage
   *  (or update) the override at `v`; setting `null` releases. */
  value: V | null;
  /** Server-authoritative: is the override currently engaged? */
  readonly engaged: boolean;
  /** Release the override (control resumes; the node's `seed` keeps it
   *  continuous). */
  release(): void;
};

/**
 * Bind a REACTIVE override proxy over a module's PID-override contract fragment
 * (`@lib/orchestrator/pid-override-contract`). The renderer drag code writes
 * `proxy.value = v` (or `proxy.release()`) and reads `proxy.engaged`; nothing
 * else touches the slot. Reactive because every accessor reads the reactive
 * `session.state`, so templates/`watch` track it for free — the same principle
 * as the rest of this client (all authoritative state lives server-side, the
 * renderer holds echoes).
 *
 * Reusable by ANY module (not disparity-specific): a module with one PID node
 * uses the default `pidOverride` state key + command; a multi-node module
 * passes distinct `stateKey`/`command` names matching its contract.
 *
 * `V` is the module's node value type (e.g. `{ l, r }` volts) — supply it
 * explicitly, it can't be inferred from the untyped state key.
 */
export function usePidOverride<C extends Contract, V>(
  session: Session<C>,
  options: { stateKey?: string; command?: string } = {},
): PidOverrideProxy<V> {
  const stateKey = options.stateKey ?? PID_OVERRIDE_KEYS.state;
  const command = options.command ?? PID_OVERRIDE_KEYS.command;
  const read = (): PidOverrideState<V> =>
    ((session.state as Record<string, unknown>)[stateKey] as
      | PidOverrideState<V>
      | undefined) ?? { engaged: false, value: null };
  const send = (payload: PidOverrideCommand<V>): void => {
    // The command is contract-declared on the module, not statically known
    // here (this helper is module-generic) — dispatch by name.
    void session.call(command as keyof CommandsOf<C>, payload as never);
  };
  return reactive({
    get value(): V | null {
      return read().value;
    },
    set value(v: V | null) {
      if (v === null) send({ release: true });
      else send({ value: v });
    },
    get engaged(): boolean {
      return read().engaged;
    },
    release(): void {
      send({ release: true });
    },
  }) as PidOverrideProxy<V>;
}
