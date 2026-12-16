// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The single config-store authority, transport-free: a per-document cache and op queue
// (broadcasts never show uncommitted values, concurrent writes never tear) and
// notify-except-origin. The fs backend is injected; the one real instance lives in MAIN.
// Every mutation is a key-level patch and returns the resulting document.
// spec: docs/spec/orchestration/store.md#store-authority

import { applyOps, type PatchOp } from "./store-patch.js";

export type Path = string | string[];
export type StoreListener = (value: unknown) => void;
export type StoreOp = "read" | "read-once" | "patch" | "clear" | "list";
/** `value` is undefined for a directory invalidation. */
export type StoreChangeSink = (path: string[], value: unknown, directory: boolean) => void;

/** One client's view of the authority; payloads and results are decoded values. */
export interface StoreConnection {
  request(op: StoreOp, path: string[], payload?: unknown): Promise<unknown>;
  subscribe(path: string[], directory: boolean): void;
}

/** The disk-facing primitives the authority persists through. Satisfied by
 *  `app/orchestrator/store.ts` (JSON files under `<FOVEA_DATA_PATH>/store`). */
export interface StoreFsBackend {
  read<T>(segments: string[], fallback: T): Promise<T>;
  write(segments: string[], value: unknown): Promise<void>;
  clear(segments: string[]): Promise<void>;
  clearNamespace?(segments: string[]): Promise<void>;
  list(...segments: string[]): Promise<string[]>;
}

interface Doc {
  readonly key: string;
  value: unknown;
  loaded: boolean;
  op: Promise<void>;
  readonly listeners: Set<StoreListener>;
}

export type StoreAuthority = ReturnType<typeof createStoreAuthority>;

const asArray = (segments: Path): string[] =>
  typeof segments === "string" ? [segments] : segments;
export const keyOf = (segments: Path): string => asArray(segments).join("/");

export function createStoreAuthority(fs: StoreFsBackend) {
  const docs = new Map<string, Doc>();
  const directories = new Map<string, Set<() => void>>();
  const clearing = new Set<string>();
  const under = (key: string, root: string) => key === root || key.startsWith(root + "/");

  function docFor(segments: Path): Doc {
    const key = keyOf(segments);
    let doc = docs.get(key);
    if (!doc)
      docs.set(key, (doc = { key, value: undefined, loaded: false, op: Promise.resolve(), listeners: new Set() }));
    return doc;
  }

  function notifyDocument(doc: Doc, value: unknown, except?: StoreListener): void {
    for (const fn of doc.listeners) if (fn !== except) fn(value);
  }

  function notify(doc: Doc, value: unknown, except?: StoreListener): void {
    notifyDocument(doc, value, except);
    const parent = doc.key.substring(0, doc.key.lastIndexOf("/"));
    directories.get(parent)?.forEach((invalidate) => invalidate());
  }

  function enqueue<T>(doc: Doc, op: () => Promise<T>): Promise<T> {
    if ([...clearing].some((root) => under(doc.key, root))) {
      return Promise.reject(new Error("Store preferences are being reset."));
    }
    const run = doc.op.then(op, op);
    doc.op = run.then(() => undefined, () => undefined);
    return run;
  }

  async function load(doc: Doc, segments: Path, fallback: unknown): Promise<unknown> {
    if (!doc.loaded) {
      doc.value = await fs.read(asArray(segments), fallback);
      doc.loaded = true;
    }
    return doc.value;
  }

  function read<T>(segments: Path, fallback: T): Promise<T> {
    const doc = docFor(segments);
    return enqueue(doc, () => load(doc, segments, fallback) as Promise<T>);
  }

  /** Merge key-level ops (or a `{ replace }`), persist, then broadcast to every
   *  subscriber but `except`. The cache moves only after the write succeeds. */
  function patch(segments: Path, ops: readonly PatchOp[], except?: StoreListener): Promise<unknown> {
    const doc = docFor(segments);
    return enqueue(doc, async () => {
      const value = applyOps(await load(doc, segments, {}), ops);
      await fs.write(asArray(segments), value);
      doc.value = value;
      notify(doc, value, except);
      return value;
    });
  }

  function clear(segments: Path, except?: StoreListener): Promise<void> {
    const doc = docFor(segments);
    return enqueue(doc, async () => {
      doc.value = undefined;
      doc.loaded = false;
      await fs.clear(asArray(segments));
      notify(doc, undefined, except);
    });
  }

  async function clearNamespace(segments: readonly string[]): Promise<void> {
    if (!segments.length || segments.some((s) => !s || s === "." || s === ".." || /[/\\]/.test(s))) {
      throw new Error("Invalid preference namespace.");
    }
    if (!fs.clearNamespace) throw new Error("Store namespace clearing is unavailable.");
    const root = segments.join("/");
    if ([...clearing].some((other) => under(other, root) || under(root, other))) {
      throw new Error("Store preferences are already being reset.");
    }
    clearing.add(root);
    try {
      const pending = [...docs.values()].filter((doc) => under(doc.key, root));
      await Promise.all(pending.map((doc) => doc.op));
      await fs.clearNamespace([...segments]);
    } finally {
      // The filesystem may have removed part of a namespace before erroring.
      // Invalidate the whole range so the next instance reads the actual disk.
      clearing.delete(root);
      for (const [key, listeners] of directories) {
        if (under(key, root)) listeners.forEach((invalidate) => invalidate());
      }
      for (const doc of [...docs.values()].filter((entry) => under(entry.key, root))) {
        doc.value = undefined;
        doc.loaded = false;
        if (doc.listeners.size) notifyDocument(doc, undefined);
        else docs.delete(doc.key);
      }
    }
  }

  function subscribe(segments: Path, listener: StoreListener): () => void {
    const doc = docFor(segments);
    doc.listeners.add(listener);
    return () => void doc.listeners.delete(listener);
  }

  function subscribeDirectory(segments: Path, invalidate: () => void): () => void {
    const key = keyOf(segments);
    let listeners = directories.get(key);
    if (!listeners) directories.set(key, (listeners = new Set()));
    listeners.add(invalidate);
    return () => {
      if (listeners.delete(invalidate) && !listeners.size) directories.delete(key);
    };
  }

  return {
    read,
    patch,
    clear,
    clearNamespace,
    list: (...segments: string[]) => fs.list(...segments),
    subscribe,
    subscribeDirectory,
  };
}

/** Serve one client (a window or a child process). Its own writes are never echoed
 *  back to it; `close` drops every subscription it made. */
export function serveStoreClient(
  authority: StoreAuthority,
  push: StoreChangeSink,
): StoreConnection & { close(): void } {
  const documents = new Map<string, { listener: StoreListener; unsubscribe: () => void }>();
  const directories = new Map<string, () => void>();
  const own = (path: string[]) => documents.get(keyOf(path))?.listener;

  function subscribe(path: string[], directory: boolean): void {
    const key = keyOf(path);
    if (directory) {
      if (!directories.has(key))
        directories.set(key, authority.subscribeDirectory(path, () => push(path, undefined, true)));
    } else if (!documents.has(key)) {
      const listener: StoreListener = (value) => push(path, value, false);
      documents.set(key, { listener, unsubscribe: authority.subscribe(path, listener) });
    }
  }

  async function request(op: StoreOp, path: string[], payload?: unknown): Promise<unknown> {
    switch (op) {
      case "read":
        subscribe(path, false);
        return authority.read(path, payload);
      case "read-once":
        return authority.read(path, payload);
      case "patch":
        return authority.patch(path, (payload ?? []) as PatchOp[], own(path));
      case "clear":
        return authority.clear(path, own(path));
      case "list":
        return authority.list(...path);
      default:
        throw new Error(`unknown store op: ${String(op)}`);
    }
  }

  return {
    request,
    subscribe,
    close() {
      for (const { unsubscribe } of documents.values()) unsubscribe();
      documents.clear();
      for (const unsubscribe of directories.values()) unsubscribe();
      directories.clear();
    },
  };
}
