import type {
  TelemetryEntry, TelemetryPage, TelemetryPublication, TelemetryQuery,
  TelemetrySource, TelemetryTopicSummary, TelemetryUpdate,
} from "./types.js";
import { isTelemetryTopicChild, MAX_TELEMETRY_PAGE, telemetryTopicFamily } from "./validation.js";

export const MAX_TELEMETRY_SELECTION = 8;
const MAX_WATCHES = 16;
const MAX_PENDING_UPDATES = 64;
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_REQUESTS = 32;

type Operation = { op: "publish"; topic: string; publication: TelemetryPublication }
  | { op: "query"; topic: string; query?: TelemetryQuery }
  | { op: "snapshot"; topics: readonly string[] }
  | { op: "watch"; topic: string } | { op: "watch-family"; selector: string }
  | { op: "finish"; watch: number };
type ClientMessage = { type: "telemetry:request"; id: number; operation: Operation }
  | { type: "telemetry:dispose"; id: number }
  | { type: "telemetry:ack"; id: number; batch: number };
type ServerMessage = { type: "telemetry:response"; id: number; ok: true; result: unknown }
  | { type: "telemetry:response"; id: number; ok: false; error: string }
  | { type: "telemetry:updates"; id: number; batch: number; updates: InstanceTelemetryUpdate[] };

type Payload = TelemetryEntry["payload"];
export interface TelemetrySeed<P extends Payload = Payload> {
  epoch: string;
  topic: string;
  entry: TelemetryEntry<P> | null;
  through: number;
  droppedThrough: number | null;
}

export type InstanceTelemetryUpdate<P extends Payload = Payload> =
  Exclude<TelemetryUpdate, { kind: "entry" }>
  | { kind: "entry"; entry: TelemetryEntry<P> }
  | { kind: "unrecognized"; epoch: string; topic: string; seq: number }
  | { kind: "gap"; epoch: string; topic: string; through: number; discarded: number };

interface SeededWatch<S> {
  /** Main's atomic seed. Listener updates follow this promise in delivery order. */
  ready: Promise<S>;
  dispose(): void;
  /** Unsubscribe in main and deliver all pending updates before resolving. */
  finish(): Promise<void>;
}
export type TelemetryWatch<P extends Payload = Payload> = SeededWatch<TelemetrySeed<P>>;

interface Authority {
  query(topic: string, query?: TelemetryQuery): TelemetryPage;
  topics(): TelemetryTopicSummary[];
  publish(topic: string, publication: TelemetryPublication, source: TelemetrySource): TelemetryEntry;
  subscribe(topic: string, listener: (event: TelemetryUpdate) => void): () => void;
  subscribeFamily(parent: string, listener: (event: TelemetryUpdate) => void): () => void;
}

function seedFrom(page: TelemetryPage): TelemetrySeed {
  const { droppedThrough, topic } = page.topic;
  return { epoch: page.epoch, topic, entry: page.entries[0] ?? null,
    through: page.through, droppedThrough };
}

interface PendingWatch {
  scope: string;
  dispose(): void;
  batch: number;
  inFlight: boolean;
  updates: InstanceTelemetryUpdate[];
  bytes: number;
}

/** Attach exclusively to a utility-process port. The parent supplies identity. */
export function attachInstanceTelemetry(authority: Authority, instanceId: string, post: (m: ServerMessage) => void) {
  let closed = false;
  const watches = new Map<number, PendingWatch>();
  function remove(id: number): PendingWatch | undefined {
    const watch = watches.get(id);
    watches.delete(id);
    watch?.dispose();
    return watch;
  }
  function flush(id: number, watch: PendingWatch) {
    if (watch.inFlight || !watch.updates.length) return;
    const updates = watch.updates;
    watch.updates = [];
    watch.bytes = 0;
    watch.inFlight = true;
    try { post({ type: "telemetry:updates", id, batch: ++watch.batch, updates }); }
    catch { remove(id); }
  }
  function enqueue(id: number, watch: PendingWatch, update: TelemetryUpdate) {
    const bytes = Buffer.byteLength(JSON.stringify(update));
    if (watch.updates.length >= MAX_PENDING_UPDATES || watch.bytes + bytes > MAX_PENDING_BYTES) {
      const point = update.kind === "entry" ? update.entry : update;
      const gap: InstanceTelemetryUpdate = { kind: "gap", topic: watch.scope,
        epoch: point.epoch, through: point.seq,
        discarded: watch.updates.reduce((count, item) => count + (item.kind === "gap" ? item.discarded : 1), 1) };
      watch.updates = [gap];
      watch.bytes = Buffer.byteLength(JSON.stringify(gap));
    } else {
      watch.updates.push(update);
      watch.bytes += bytes;
    }
    flush(id, watch);
  }
  function seeds(topics: readonly string[]): TelemetrySeed[] {
    const selected = new Set<string>();
    for (const selector of topics) {
      const family = telemetryTopicFamily(selector);
      if (family === undefined) selected.add(selector);
      else for (const { topic } of authority.topics()) {
        if (isTelemetryTopicChild(family, topic)) selected.add(topic);
      }
    }
    return [...selected].map(topic => seedFrom(authority.query(topic, { limit: 1 })));
  }
  return {
    receive(data: unknown): boolean {
      const message = data as ClientMessage | null;
      if (closed) return typeof message?.type === "string" && message.type.startsWith("telemetry:");
      switch (message?.type) {
        case "telemetry:dispose": remove(message.id); return true;
        case "telemetry:ack": {
          const watch = watches.get(message.id);
          if (watch?.inFlight && watch.batch === message.batch) {
            watch.inFlight = false;
            flush(message.id, watch);
          }
          return true;
        }
        case "telemetry:request": break;
        default: return false;
      }
      const { id, operation } = message;
      try {
        let result: unknown;
        switch (operation.op) {
          case "publish": result = authority.publish(operation.topic, operation.publication, { transport: "app", instanceId }); break;
          case "query": result = authority.query(operation.topic, operation.query); break;
          case "snapshot": {
            if (!Array.isArray(operation.topics) || operation.topics.length > MAX_TELEMETRY_SELECTION)
              throw new Error("Too many selected telemetry topics");
            result = seeds(operation.topics);
            break;
          }
          case "watch":
          case "watch-family": {
            if (watches.size >= MAX_WATCHES || watches.has(id)) throw new Error("Telemetry watch limit reached");
            const scope = operation.op === "watch" ? operation.topic : operation.selector;
            const watch: PendingWatch = { scope, dispose: () => {}, inFlight: false, batch: 0, updates: [], bytes: 0 };
            const onUpdate = (update: TelemetryUpdate) => enqueue(id, watch, update);
            if (operation.op === "watch") {
              result = seedFrom(authority.query(scope, { limit: 1 }));
              watch.dispose = authority.subscribe(scope, onUpdate);
            } else {
              const family = telemetryTopicFamily(scope);
              if (family === undefined) throw new Error("Expected a telemetry namespace ending in /*");
              result = seeds([scope]);
              watch.dispose = authority.subscribeFamily(family, onUpdate);
            }
            watches.set(id, watch);
            break;
          }
          case "finish": result = remove(operation.watch)?.updates ?? []; break;
          default: throw new Error("Unknown telemetry operation");
        }
        post({ type: "telemetry:response", id, ok: true, result });
      } catch (error) {
        if (operation?.op === "watch" || operation?.op === "watch-family") remove(id);
        try { post({ type: "telemetry:response", id, ok: false,
          error: error instanceof Error ? error.message : String(error) }); } catch { /* process exited */ }
      }
      return true;
    },
    dispose() {
      closed = true;
      for (const id of watches.keys()) remove(id);
    },
  };
}

/** Supply a decoder to validate arbitrary external payloads at the app boundary. */
export interface TypedTelemetryTopic<P extends Payload> {
  topic: string;
  accepts(payload: Payload): payload is P;
}
type Path<P extends Payload> = string | TypedTelemetryTopic<P>;
export interface TelemetrySearchOptions {
  order?: "latest" | "oldest";
  maxMatches?: number;
}
export interface TelemetrySearch<P extends Payload> {
  entries: TelemetryEntry<P>[];
  epoch: string;
  through: number;
  /** Retention or clear made history incomplete. */
  gap: boolean;
  /** Search stopped at the match bound or could not finish its pinned range. */
  truncated: boolean;
}

function topicName(topic: Path<Payload>): string {
  return typeof topic === "string" ? topic : topic.topic;
}

function matchesTopic<P extends Payload>(topic: Path<P>, entry: TelemetryEntry | null): entry is TelemetryEntry<P> {
  return entry !== null && (typeof topic === "string" || topic.accepts(entry.payload));
}

export function createInstanceTelemetryClient(options: {
  instanceId: string;
  post(message: ClientMessage): void;
  onListenerError?(error: unknown): void;
  timeoutMs?: number;
}) {
  let next = 0;
  let closed = false;
  const requests = new Map<number, { ok(value: unknown): void; fail(error: Error): void }>();
  const watches = new Map<number, (message: Extract<ServerMessage, { type: "telemetry:updates" }>) => void>();

  function post(message: ClientMessage): void { options.post(message); }
  function request<T>(operation: Operation, id = ++next): Promise<T> {
    if (closed) return Promise.reject(new Error("Telemetry client disposed"));
    if (requests.size >= MAX_REQUESTS) return Promise.reject(new Error("Telemetry request limit reached"));
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        requests.delete(id);
        reject(new Error("Telemetry " + operation.op + " timed out"));
      }, options.timeoutMs ?? 2500);
      timeout.unref?.();
      requests.set(id, {
        ok(value) { clearTimeout(timeout); resolve(value as T); },
        fail(error) { clearTimeout(timeout); reject(error); },
      });
      try { post({ type: "telemetry:request", id, operation }); }
      catch (error) {
        requests.delete(id);
        clearTimeout(timeout);
        reject(error);
      }
    });
  }
  const query = (topic: string, query?: TelemetryQuery) => request<TelemetryPage>({ op: "query", topic, query });
  const snapshot = (topics: readonly string[]) => request<TelemetrySeed[]>({ op: "snapshot", topics: [...topics] });
  const exists = async (topic: Path<Payload>) => (await query(topicName(topic), { limit: 1 })).topic.entries > 0;
  async function latest<P extends Payload>(topic: Path<P>): Promise<TelemetryEntry<P> | null> {
    const entry = (await query(topicName(topic), { limit: 1 })).entries[0] ?? null;
    return matchesTopic(topic, entry) ? entry : null;
  }
  async function findAll<P extends Payload>(topic: Path<P>,
    predicate: (entry: TelemetryEntry<P>) => boolean, options: TelemetrySearchOptions = {},
  ): Promise<TelemetrySearch<P>> {
    const order = options.order === "oldest" ? "asc" : "desc";
    const requested = Math.floor(options.maxMatches ?? MAX_TELEMETRY_PAGE) || 1;
    const max = Math.max(1, Math.min(MAX_TELEMETRY_PAGE, requested));
    const name = topicName(topic);
    const limit = 64;
    let page = await query(name, { order, limit });
    const { epoch, through, topic: initial } = page;
    const result: TelemetrySearch<P> = { entries: [], epoch, through, gap: page.gap, truncated: false };
    // The store retains at most one maximum-sized page of entries per topic.
    // Its byte limit can split that history over many smaller replies.
    let remaining = Math.min(initial.entries, MAX_TELEMETRY_PAGE);
    let cursor: number | undefined;
    while (true) {
      if (page.epoch !== epoch || page.through !== through ||
        page.topic.droppedThrough !== initial.droppedThrough) {
        result.gap = true;
        result.truncated = true;
        return result;
      }
      for (let j = 0; j < page.entries.length; j++) {
        const entry = page.entries[j];
        if (!matchesTopic(topic, entry) || !predicate(entry)) continue;
        result.entries.push(entry);
        if (result.entries.length === max) {
          result.truncated = j < page.entries.length - 1 || page.nextCursor !== null;
          return result;
        }
      }
      const nextCursor = page.nextCursor;
      if (nextCursor === null) return result;
      remaining -= page.entries.length;
      if (remaining <= 0 || page.entries.at(-1)?.seq !== nextCursor
        || (cursor !== undefined && (order === "asc" ? nextCursor <= cursor : nextCursor >= cursor))) {
        result.truncated = true;
        return result;
      }
      cursor = nextCursor;
      page = await query(name, { order, cursor, limit, epoch, through });
    }
  }
  async function find<P extends Payload>(topic: Path<P>,
    predicate: (entry: TelemetryEntry<P>) => boolean, options?: Omit<TelemetrySearchOptions, "maxMatches">,
  ): Promise<TelemetryEntry<P> | null> {
    const result = await findAll(topic, predicate, { ...options, maxMatches: 1 });
    if (result.entries.length === 0 && result.truncated)
      throw new Error("Telemetry history changed before the search completed");
    return result.entries[0] ?? null;
  }
  function openWatch<Raw, Seed>(operation: Extract<Operation, { op: "watch" | "watch-family" }>,
    listener: (update: InstanceTelemetryUpdate) => void, decode: (seed: Raw) => Seed,
  ): SeededWatch<Seed> {
    const id = ++next;
    function deliver(updates: InstanceTelemetryUpdate[]) {
      for (const update of updates) {
        if (!watches.has(id)) return;
        try { listener(update); } catch (error) { options.onListenerError?.(error); }
      }
    }
    function dispose() {
      if (!watches.delete(id)) return;
      try { post({ type: "telemetry:dispose", id }); } catch { /* parent exited */ }
    }
    const ready = request<Raw>(operation, id).then(decode).catch(error => { dispose(); throw error; });
    watches.set(id, message => {
      void ready.then(() => {
        deliver(message.updates);
        if (watches.has(id)) post({ type: "telemetry:ack", id, batch: message.batch });
      }).catch(error => options.onListenerError?.(error));
    });
    let finished: Promise<void> | undefined;
    return { ready, dispose, finish() {
      return finished ??= (async () => {
        try {
          await ready;
          if (watches.has(id)) deliver(await request<InstanceTelemetryUpdate[]>({ op: "finish", watch: id }));
        } finally { dispose(); }
      })();
    } };
  }
  function watch<P extends Payload>(topic: Path<P>, listener: (update: InstanceTelemetryUpdate<P>) => void): TelemetryWatch<P> {
    return openWatch<TelemetrySeed, TelemetrySeed<P>>({ op: "watch", topic: topicName(topic) }, update => {
      if (update.kind !== "entry") listener(update);
      else if (matchesTopic(topic, update.entry)) listener({ kind: "entry", entry: update.entry });
      else {
        const { epoch, topic, seq } = update.entry;
        listener({ kind: "unrecognized", epoch, topic, seq });
      }
    }, seed => ({ ...seed, entry: matchesTopic(topic, seed.entry) ? seed.entry : null }));
  }
  function watchFamily(selector: string, listener: (update: InstanceTelemetryUpdate) => void) {
    return openWatch<TelemetrySeed[], TelemetrySeed[]>({ op: "watch-family", selector }, listener, seeds => seeds);
  }
  return {
    instanceId: options.instanceId, query, snapshot, exists, latest, find, findAll, watch, watchFamily,
    publish: <P extends Payload>(topic: string, publication: TelemetryPublication<P>) =>
      request<TelemetryEntry<P>>({ op: "publish", topic, publication }),
    receive(data: unknown): boolean {
      const message = data as ServerMessage | null;
      if (message?.type === "telemetry:response") {
        const pending = requests.get(message.id);
        requests.delete(message.id);
        if (message.ok) pending?.ok(message.result);
        else pending?.fail(new Error(message.error));
        return true;
      }
      if (message?.type !== "telemetry:updates") return false;
      watches.get(message.id)?.(message);
      return true;
    },
    dispose() {
      closed = true;
      for (const id of watches.keys()) {
        try { post({ type: "telemetry:dispose", id }); } catch { /* parent exited */ }
      }
      watches.clear();
      for (const pending of requests.values()) pending.fail(new Error("Telemetry client disposed"));
      requests.clear();
    },
  };
}

export type InstanceTelemetryClient = ReturnType<typeof createInstanceTelemetryClient>;
