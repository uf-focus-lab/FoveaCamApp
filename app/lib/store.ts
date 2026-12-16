// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Renderer config store: Vue-reactive documents over the shared store client, talking to
// MAIN (the single authority) through foveaBridge, so a document outlives any
// orchestrator instance. Edits leave as key-level patches; other windows' edits apply
// onto the same reactive object.
// spec: docs/spec/orchestration/store.md#store-client

import { reactive, toRaw, watch } from "vue";
import { diffKeys, replaceInPlace } from "./store-patch.js";
import { wireDecode, wireEncode } from "./store-codec.js";
import { createStoreClient, type StoreClient, type StoreTransport } from "./store-client.js";

/** `toRaw` first: structuredClone refuses a Vue proxy. */
function snapshot<T>(value: T): T {
  return structuredClone(toRaw(value as object)) as T;
}

function bridgeTransport(bridge: Window["foveaBridge"]): StoreTransport {
  return {
    async request(op, path, payload) {
      switch (op) {
        case "read":
          return wireDecode(await bridge.readStore(path, wireEncode(payload)));
        case "read-once":
          return wireDecode(await bridge.readStoreOnce(path, wireEncode(payload)));
        case "patch":
          return wireDecode(await bridge.patchStore(path, wireEncode(payload)));
        case "clear":
          return bridge.clearStore(path);
        case "list":
          return bridge.listStore(path);
      }
    },
    // Main subscribes a window to a document on its first read.
    subscribe() {},
    onChanged: (sink) =>
      void bridge.onStoreChanged((path, value) => sink(path, wireDecode(value as string), false)),
  };
}

let shared: StoreClient | undefined;
const client = () => (shared ??= createStoreClient(bridgeTransport(window.foveaBridge)));
const asArray = (segments: string | string[]) => (typeof segments === "string" ? [segments] : segments);

export default class Store {
  private static readonly documents = new Map<string, object>();
  private static readonly origins = new WeakMap<object, string[]>();

  static async open<
    T extends object,
    R extends object = T extends Array<infer _> ? T : Partial<T>,
  >(segments: string | string[], fallback: R = {} as R): Promise<R> {
    const path = asArray(segments);
    const key = path.join("/");
    const cached = this.documents.get(key);
    if (cached) return cached as R;

    const store = client();
    const tracked = reactive(await store.read(path, fallback)) as R;
    // The last document main acknowledged; every local patch is a diff against it.
    let acked = snapshot(tracked);
    let applying = false;
    let writePending = false;
    const adopt = (value: unknown) => {
      applying = true;
      try {
        replaceInPlace(tracked, value);
        acked = snapshot(tracked);
      } finally {
        applying = false;
      }
    };
    const queueWrite = () => {
      if (applying || writePending) return;
      writePending = true;
      queueMicrotask(() => {
        writePending = false;
        const ops = diffKeys(tracked, acked);
        if (ops.length === 0) return;
        const sent = (acked = snapshot(tracked));
        store.patch(path, ops, adopt).then(
          (merged) => {
            if (acked === sent && !writePending) adopt(merged);
          },
          async (error) => {
            console.error(`[store] ${key}: edit not saved, reverting:`, error);
            adopt(await store.readOnce(path, fallback));
          },
        );
      });
    };
    watch(() => tracked, queueWrite, { deep: true });
    store.subscribe(path, adopt);

    this.documents.set(key, tracked);
    this.origins.set(tracked, path);
    return tracked;
  }

  static clear(store: object): Promise<void>;
  static clear(...segments: string[]): Promise<void>;
  static async clear(seg: string | object, ...segments: string[]): Promise<void> {
    const path = typeof seg === "object" ? this.origins.get(seg) : [seg, ...segments];
    if (!path) throw new Error("Object is not a store instance");
    await client().clear(path);
  }

  static list(...segments: string[]): Promise<string[]> {
    return client().list(...segments);
  }

  /** One-shot plain snapshot that does not subscribe (enumeration). */
  static read<T>(segments: string | string[], fallback: T): Promise<T> {
    return client().readOnce(asArray(segments), fallback);
  }
}
