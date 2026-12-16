import { randomUUID } from "node:crypto";
import type { TelemetryEntry, TelemetryPage, TelemetryQuery, TelemetrySource, TelemetryTopicSummary, TelemetryUpdate } from "../lib/telemetry/types";
import {
  MAX_TELEMETRY_BYTES, MAX_TELEMETRY_PAGE, MAX_TELEMETRY_RESULT_BYTES, TelemetryError,
  matchesTelemetryFilter, validateTelemetryPublication, validateTelemetryQuery, validateTelemetryTopic,
} from "../lib/telemetry/validation";

export const TELEMETRY_RETENTION = {
  topics: 128,
  entries: 4096,
  entriesPerTopic: MAX_TELEMETRY_PAGE,
  bytes: 32 * 1024 * 1024,
};

interface StoredEntry {
  entry: TelemetryEntry;
  bytes: number;
}
interface TopicHistory {
  entries: StoredEntry[];
  droppedThrough: number | null;
}

/** Main-process owner. No session, listener or subscriber owns history. */
export class TelemetryStore {
  readonly epoch = randomUUID();
  private seq = 0;
  private bytes = 0;
  /** Upper bound on removed history when a topic's empty slot is reused. */
  private forgottenThrough: number | null = null;
  private readonly history = new Map<string, TopicHistory>();
  private readonly entries = new Map<number, StoredEntry>();
  private readonly subscribers = new Map<string, Set<(update: TelemetryUpdate) => void>>();

  constructor(private readonly observe?: (update: TelemetryUpdate) => void) {}

  publish(topic: string, raw: unknown, source: TelemetrySource, accepted?: (entry: TelemetryEntry) => void): TelemetryEntry {
    validateTelemetryTopic(topic);
    const publication = validateTelemetryPublication(raw);
    const entry: TelemetryEntry = Object.freeze({
      ...publication, epoch: this.epoch, seq: this.seq + 1, topic, receivedAt: Date.now(),
      source: Object.freeze({ ...source }),
    });
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (bytes > MAX_TELEMETRY_BYTES) throw new TelemetryError("entry_too_large", "Telemetry entry exceeds 512 KiB", 413);

    let state = this.history.get(topic);
    if (!state) {
      if (this.history.size >= TELEMETRY_RETENTION.topics) {
        const reusable = [...this.history].find(([, candidate]) => candidate.entries.length === 0);
        if (!reusable) throw new TelemetryError("topic_limit", "Too many retained topics; clear a topic before adding another", 429);
        this.history.delete(reusable[0]);
        const { droppedThrough } = reusable[1];
        if (droppedThrough !== null) this.forgottenThrough = Math.max(this.forgottenThrough ?? 0, droppedThrough);
      }
      state = { entries: [], droppedThrough: this.forgottenThrough };
      this.history.set(topic, state);
    }
    this.seq = entry.seq;
    const record = { entry, bytes };
    state.entries.push(record);
    this.entries.set(entry.seq, record);
    this.bytes += bytes;
    if (state.entries.length > TELEMETRY_RETENTION.entriesPerTopic) this.evict(state.entries[0]);
    while (this.bytes > TELEMETRY_RETENTION.bytes || this.entries.size > TELEMETRY_RETENTION.entries) {
      this.evict(this.entries.values().next().value!);
    }
    try { accepted?.(entry); } catch { /* Diagnostics must not change the result of a commit. */ }
    this.notify(topic, { kind: "entry", entry });
    return entry;
  }

  clear(topic: string): Extract<TelemetryUpdate, { kind: "clear" }> {
    validateTelemetryTopic(topic);
    const update = { kind: "clear", epoch: this.epoch, seq: ++this.seq, topic } as const;
    const state = this.history.get(topic);
    if (state) {
      for (const record of state.entries) this.remove(record);
      state.entries.length = 0;
      state.droppedThrough = update.seq;
    }
    this.notify(topic, update);
    return update;
  }

  private remove({ entry, bytes }: StoredEntry): void {
    this.entries.delete(entry.seq);
    this.bytes -= bytes;
  }

  private evict(record: StoredEntry): void {
    this.remove(record);
    const state = this.history.get(record.entry.topic)!;
    state.entries.shift();
    state.droppedThrough = record.entry.seq;
  }

  exists(topic: string): boolean {
    return (this.history.get(validateTelemetryTopic(topic))?.entries.length ?? 0) > 0;
  }

  get(topic: string, seq: number): TelemetryEntry | null {
    validateTelemetryTopic(topic);
    const entry = this.entries.get(seq)?.entry;
    return entry?.topic === topic ? entry : null;
  }

  summary(topic: string): TelemetryTopicSummary {
    const state = this.history.get(validateTelemetryTopic(topic));
    return {
      topic, entries: state?.entries.length ?? 0,
      oldestSeq: state?.entries[0]?.entry.seq ?? null,
      latestSeq: state?.entries.at(-1)?.entry.seq ?? null,
      droppedThrough: state ? state.droppedThrough : this.forgottenThrough,
    };
  }

  topics(): TelemetryTopicSummary[] {
    return [...this.history.keys()].sort().map(topic => this.summary(topic)).filter(topic => topic.entries > 0);
  }

  latest(topic: string, query: TelemetryQuery = {}): TelemetryEntry | null {
    return this.query(topic, { ...query, order: "desc", limit: 1 }).entries[0] ?? null;
  }

  query(topic: string, query: TelemetryQuery = {}): TelemetryPage {
    const { order = "desc", limit = 50, cursor, after = 0, epoch, through = this.seq, where } = validateTelemetryQuery(query);
    if (epoch !== undefined && epoch !== this.epoch) throw new TelemetryError("epoch_changed", "Telemetry history belongs to a different app launch", 409);
    if (through > this.seq) throw new TelemetryError("invalid_watermark", "The requested watermark is newer than this store");
    const summary = this.summary(topic);
    const gap = summary.droppedThrough !== null
      && (order === "asc" ? Math.max(after, cursor ?? 0) : after) < summary.droppedThrough;
    const page: TelemetryPage = { epoch: this.epoch, through, topic: summary, entries: [], nextCursor: null, gap };
    const history = this.history.get(topic)?.entries ?? [];
    let bytes = Buffer.byteLength(JSON.stringify(page));
    for (let offset = 0; offset < history.length; offset++) {
      const record = history[order === "desc" ? history.length - offset - 1 : offset];
      const { entry } = record;
      if (entry.seq <= after || entry.seq > through) continue;
      if (cursor !== undefined && (order === "desc" ? entry.seq >= cursor : entry.seq <= cursor)) continue;
      if (where && !where.every(filter => matchesTelemetryFilter(entry, filter))) continue;
      if (page.entries.length >= limit || bytes + record.bytes + 1 > MAX_TELEMETRY_RESULT_BYTES - 512) {
        page.nextCursor = page.entries.at(-1)!.seq;
        break;
      }
      page.entries.push(entry);
      bytes += record.bytes + 1;
    }
    return page;
  }

  subscribe(topic: string, listener: (update: TelemetryUpdate) => void): () => void {
    return this.addSubscriber(validateTelemetryTopic(topic), listener);
  }

  subscribeFamily(parent: string, listener: (update: TelemetryUpdate) => void): () => void {
    return this.addSubscriber(validateTelemetryTopic(parent) + "/*", listener);
  }

  private addSubscriber(topic: string, listener: (update: TelemetryUpdate) => void): () => void {
    let listeners = this.subscribers.get(topic);
    if (!listeners) this.subscribers.set(topic, listeners = new Set());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.subscribers.get(topic) === listeners) this.subscribers.delete(topic);
    };
  }

  private notify(topic: string, update: TelemetryUpdate): void {
    try { this.observe?.(update); } catch { /* A diagnostics observer cannot interrupt publication. */ }
    const slash = topic.lastIndexOf("/");
    const family = slash < 0 ? undefined : this.subscribers.get(topic.slice(0, slash) + "/*");
    for (const listener of [...this.subscribers.get(topic) ?? [], ...family ?? []]) {
      try { listener(update); } catch { /* One consumer cannot interrupt publication. */ }
    }
  }
}
