// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One config-store client for every process that is not MAIN: the renderer (over
// foveaBridge) and the orchestrator and probe (over parentPort). Main never echoes a
// client's own write, so a mutation notifies this client's local subscribers with the
// document main returns.
// spec: docs/spec/orchestration/store.md#store-client

import { wireDecode, wireEncode } from "./store-codec.js";
import type { PatchOp } from "./store-patch.js";
import type { StoreChangeSink, StoreConnection, StoreOp } from "./store-authority.js";

export type Path = string | string[];
export type StoreListener = (value: unknown) => void;

export interface StoreTransport extends StoreConnection {
  onChanged(sink: StoreChangeSink): void;
}

/** Value-bearing fields are wire-encoded: structured clone strips a Mat's `shape`. */
export interface StoreReqMessage {
  type: "store:req";
  reqId: number;
  op: StoreOp;
  path: string[];
  payload?: string;
}
export interface StoreSubscribeMessage {
  type: "store:subscribe";
  path: string[];
  directory?: boolean;
}
export type StoreClientMessage = StoreReqMessage | StoreSubscribeMessage;

export interface StoreResMessage {
  type: "store:res";
  reqId: number;
  ok: boolean;
  value?: string;
  error?: string;
}
export type StoreChangedMessage =
  | { type: "store:changed"; path: string[]; directory?: false; value: string }
  | { type: "store:changed"; path: string[]; directory: true };
export type StoreServerMessage = StoreResMessage | StoreChangedMessage;

export const isStoreClientMessage = (msg: unknown): msg is StoreClientMessage => {
  const type = (msg as { type?: unknown } | null)?.type;
  return type === "store:req" || type === "store:subscribe";
};
export const isStoreServerMessage = (msg: unknown): msg is StoreServerMessage => {
  const type = (msg as { type?: unknown } | null)?.type;
  return type === "store:res" || type === "store:changed";
};

/** Request/response correlation over a message port. */
export function messageTransport(link: {
  post(msg: StoreClientMessage): void;
  onMessage(cb: (msg: StoreServerMessage) => void): void;
}): StoreTransport {
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let seq = 0;
  let changed: StoreChangeSink = () => {};
  link.onMessage((msg) => {
    if (msg.type === "store:changed") {
      changed(msg.path, msg.directory ? undefined : wireDecode(msg.value), msg.directory === true);
      return;
    }
    const waiter = pending.get(msg.reqId);
    if (!waiter) return;
    pending.delete(msg.reqId);
    if (msg.ok) waiter.resolve(wireDecode(msg.value));
    else waiter.reject(new Error(msg.error ?? "store authority error"));
  });
  return {
    request: (op, path, payload) =>
      new Promise((resolve, reject) => {
        const reqId = ++seq;
        pending.set(reqId, { resolve, reject });
        link.post({ type: "store:req", reqId, op, path, payload: payload === undefined ? undefined : wireEncode(payload) });
      }),
    subscribe: (path, directory) =>
      link.post(directory ? { type: "store:subscribe", path, directory: true } : { type: "store:subscribe", path }),
    onChanged: (sink) => {
      changed = sink;
    },
  };
}

export type StoreClient = ReturnType<typeof createStoreClient>;

const asArray = (segments: Path): string[] => (typeof segments === "string" ? [segments] : segments);
const keyOf = (segments: Path): string => asArray(segments).join("/");

export function createStoreClient(transport: StoreTransport) {
  const documents = new Map<string, Set<StoreListener>>();
  const directories = new Map<string, Set<() => void>>();
  const counts = { writes: 0, updates: 0, clears: 0 };

  transport.onChanged((path, value, directory) => {
    if (directory) directories.get(keyOf(path))?.forEach((invalidate) => invalidate());
    else documents.get(keyOf(path))?.forEach((listener) => listener(value));
  });

  function notify(path: string[], value: unknown, except?: StoreListener): void {
    documents.get(keyOf(path))?.forEach((listener) => listener !== except && listener(value));
  }

  async function patch(segments: Path, ops: readonly PatchOp[], except?: StoreListener): Promise<unknown> {
    const path = asArray(segments);
    const value = await transport.request("patch", path, ops);
    notify(path, value, except);
    return value;
  }

  return {
    /** Read a document and subscribe this process to its changes. */
    read: <T>(segments: Path, fallback: T) => transport.request("read", asArray(segments), fallback) as Promise<T>,
    /** One-shot read that does not subscribe. */
    readOnce: <T>(segments: Path, fallback: T) => transport.request("read-once", asArray(segments), fallback) as Promise<T>,
    patch,
    async write(segments: Path, value: unknown): Promise<void> {
      await patch(segments, [{ replace: value }]);
      counts.writes++;
    },
    async update(segments: Path, fields: Record<string, unknown>): Promise<void> {
      await patch(segments, Object.entries(fields).map(([key, value]) => ({ key, value })));
      counts.updates++;
    },
    async clear(segments: Path): Promise<void> {
      const path = asArray(segments);
      await transport.request("clear", path);
      counts.clears++;
      notify(path, undefined);
    },
    list: (...segments: string[]) => transport.request("list", segments) as Promise<string[]>,
    /** Fires on every change from any window or process; pair with `read` for the initial value. */
    subscribe(segments: Path, listener: StoreListener): () => void {
      const key = keyOf(segments);
      let listeners = documents.get(key);
      if (!listeners) {
        documents.set(key, (listeners = new Set()));
        transport.subscribe(asArray(segments), false);
      }
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Invalidate on direct child changes, including documents with new ids. */
    subscribeDirectory(segments: Path, invalidate: () => void): () => void {
      const key = keyOf(segments);
      let listeners = directories.get(key);
      if (!listeners) {
        directories.set(key, (listeners = new Set()));
        transport.subscribe(asArray(segments), true);
      }
      listeners.add(invalidate);
      return () => void listeners.delete(invalidate);
    },
    counts: (): Readonly<typeof counts> => counts,
  };
}
