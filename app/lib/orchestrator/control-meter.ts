// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Control messages (requests, replies, state, telemetry, streams) per topic and direction;
// frame payloads have their own counters.
// spec: docs/spec/orchestration/metering.md#control-meter

const RATE_WINDOW_S = 5;

export type ControlTopicStats = { messages: number; bytes: number; messagesPerSec: number; bytesPerSec: number };
export type ControlStats = {
  snapshotAt: number;
  /** Rates cover the last whole seconds, this many of them. */
  rateWindowS: number;
  /** Renderer → orchestrator. */
  in: Record<string, ControlTopicStats>;
  /** Orchestrator → renderer. */
  out: Record<string, ControlTopicStats>;
};

/** Approximate structured-clone size: 8 bytes a number, a string's length, buffers whole. */
export function approximateBytes(value: unknown): number {
  switch (typeof value) {
    case "number": case "bigint": return 8;
    case "string": return value.length;
    case "boolean": return 1;
    case "object": break;
    default: return 0;
  }
  if (value === null) return 0;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
  let total = 0;
  if (Array.isArray(value)) for (const item of value) total += approximateBytes(item);
  else for (const key in value) total += key.length + approximateBytes((value as Record<string, unknown>)[key]);
  return total;
}

type Bin = { second: number; messages: number; bytes: number };
type Entry = { messages: number; bytes: number; bins: Bin[] };

export class ControlMeter {
  private readonly topics = { in: new Map<string, Entry>(), out: new Map<string, Entry>() };

  constructor(private readonly now: () => number = Date.now) {}

  record(direction: "in" | "out", topic: string, payload: unknown): void {
    const bytes = approximateBytes(payload);
    let entry = this.topics[direction].get(topic);
    if (!entry) this.topics[direction].set(topic, entry = { messages: 0, bytes: 0, bins: [] });
    entry.messages++;
    entry.bytes += bytes;
    const second = Math.floor(this.now() / 1000);
    let bin = entry.bins.at(-1);
    if (bin?.second !== second) {
      entry.bins.push(bin = { second, messages: 0, bytes: 0 });
      if (entry.bins.length > RATE_WINDOW_S + 1) entry.bins.shift();
    }
    bin.messages++;
    bin.bytes += bytes;
  }

  snapshot(): ControlStats {
    const snapshotAt = this.now();
    const current = Math.floor(snapshotAt / 1000);
    const read = (entries: Map<string, Entry>) => Object.fromEntries([...entries].map(([topic, { messages, bytes, bins }]) => {
      const recent = bins.filter(b => b.second < current && b.second >= current - RATE_WINDOW_S);
      const rate = (key: "messages" | "bytes") => recent.reduce((sum, b) => sum + b[key], 0) / RATE_WINDOW_S;
      return [topic, { messages, bytes, messagesPerSec: rate("messages"), bytesPerSec: rate("bytes") }];
    }));
    return { snapshotAt, rateWindowS: RATE_WINDOW_S, in: read(this.topics.in), out: read(this.topics.out) };
  }
}
