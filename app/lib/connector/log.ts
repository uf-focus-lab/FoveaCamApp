// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Bounded log of every connector call and Agent operation.
// spec: docs/spec/orchestration/connector.md#operation-log

import { connectorError, type Operation } from "./types.js";

export const LOG_CAPACITY = 2000;
const MAX_LOGGED_BYTES = 4096;
const MAX_LOGGED_CHARS = 1024;

/** JSON with BigInt written as `{ "$bigint": "123" }`. */
export function connectorJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v) => typeof v === "bigint" ? { $bigint: String(v) } : v);
}

function loggable(value: unknown): unknown {
  if (value === undefined) return null;
  let text: string;
  try { text = connectorJson(value); } catch { return { unserializable: String(value) }; }
  const bytes = new TextEncoder().encode(text).length;
  return bytes > MAX_LOGGED_BYTES ? { omittedBytes: bytes } : JSON.parse(text);
}

/** The JSON round trip copies the text: a slice alone keeps the whole original in memory. */
function clipped(text: string): string {
  if (text.length <= MAX_LOGGED_CHARS) return text;
  return JSON.parse(JSON.stringify(`${text.slice(0, MAX_LOGGED_CHARS)}… (${text.length} characters)`));
}

export interface OperationRecord {
  readonly seq: number;
  acked(): void;
  progress(value: unknown): void;
  done(result: unknown): void;
  fail(error: unknown): void;
}

export class OperationLog {
  private readonly entries: Operation[] = [];
  private readonly listeners = new Set<(entry: Operation) => void>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Entries are replaced, never mutated, so a listener may keep what it receives. */
  start(who: string, command: string, args: unknown): OperationRecord {
    let entry: Operation = { seq: ++this.seq, t: this.now(), who, command: clipped(command), args: loggable(args), status: "sent" };
    this.entries.push(entry);
    if (this.entries.length > LOG_CAPACITY) this.entries.shift();
    this.emit(entry);
    const update = (patch: Partial<Operation>) => {
      const next = { ...entry, ...patch };
      const index = next.seq - this.seq - 1 + this.entries.length;
      if (index >= 0) this.entries[index] = next;
      this.emit(entry = next);
    };
    const finish = (patch: Partial<Operation>) => update({ ...patch, durationMs: this.now() - entry.t });
    return {
      seq: entry.seq,
      acked: () => update({ status: "acked", ackedAfterMs: this.now() - entry.t }),
      progress: (value) => update({ progress: loggable(value) }),
      done: (result) => finish({ status: "done", result: loggable(result) }),
      fail: (error) => {
        const { code, message } = connectorError(error);
        finish({ status: "error", error: { code: clipped(code), message: clipped(message) } });
      },
    };
  }

  /** Log an operation that runs outside the dispatcher, and so starts at once. */
  async track<T>(who: string, command: string, args: unknown, run: () => Promise<T>): Promise<T> {
    const record = this.start(who, command, args);
    record.acked();
    try {
      const value = await run();
      record.done(value);
      return value;
    } catch (error) {
      record.fail(error);
      throw error;
    }
  }

  all(): Operation[] {
    return [...this.entries];
  }

  /** Fires on start, acknowledgement, progress and end; the same `seq` replaces the earlier entry. */
  subscribe(listener: (entry: Operation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  toJsonl(): string {
    return this.entries.map(entry => JSON.stringify(entry) + "\n").join("");
  }

  private emit(entry: Operation): void {
    for (const listener of this.listeners) listener(entry);
  }
}

const PUSH_MS = 100;

/** Deliver changes in batches, one entry per `seq`. */
export function watchLog(log: OperationLog, push: (batch: Operation[]) => void): () => void {
  const pending = new Map<number, Operation>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = log.subscribe((entry) => {
    pending.set(entry.seq, entry);
    timer ??= setTimeout(() => {
      timer = undefined;
      const batch = [...pending.values()];
      pending.clear();
      push(batch);
    }, PUSH_MS);
  });
  return () => { unsubscribe(); clearTimeout(timer); };
}
