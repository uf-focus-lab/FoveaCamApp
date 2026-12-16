// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Wires the transport-free `StoreAuthority` core to its two client transports:
// renderer windows over ipcMain (each webContents gets one listener per path
// pushing `store:changed`; a patch originator is never echoed; subscriptions
// self-clean on `destroyed`), and orchestrator instances + probe over each
// child's `parentPort` (`@lib/store-proxy`). Fs backend is `orchestrator/store.ts`
// reused verbatim.
// spec: docs/spec/application/windows.md#config-store

import type { WebContents } from "electron";
import {
  createStoreAuthority,
  keyOf,
  type StoreFsBackend,
  type StoreListener,
} from "@lib/store-authority";
import { wireDecode, wireEncode } from "@lib/store-codec";
import type { PatchOp } from "@lib/store-patch";
import type {
  StoreClientMessage,
  StoreServerMessage,
} from "@lib/store-proxy";
import * as fsStore from "../orchestrator/store.js";

/** Push a `store:changed` to one renderer window (path + full value). Injected
 *  so main reuses its guarded `pushTo` (drops on a dying webContents). */
export type SendChanged = (wc: WebContents, path: string[], value: unknown) => void;

interface ClientSubs {
  readonly subs: Map<string, { listener: StoreListener; unsub: () => void }>;
}

export class StoreMain {
  private readonly authority;
  private readonly renderers = new Map<number, ClientSubs>();

  /** `fs` defaults to the real store fs primitives; injected in unit tests. */
  constructor(
    private readonly sendChanged: SendChanged,
    fs: StoreFsBackend = fsStore,
  ) {
    this.authority = createStoreAuthority(fs);
  }

  // ---- Renderer (ipcMain) surface -----------------------------------------

  /** Read a doc AND subscribe this window to future changes (the `Store.open`
   *  primitive). Values cross ipc WIRE-ENCODED (see store-codec's wire-framing
   *  note — structured clone strips a Mat's attached `shape`). */
  async read(wc: WebContents, path: string[], fallback: string): Promise<string> {
    if (wc.isDestroyed()) throw new Error("Store reader has closed.");
    this.rendererListener(wc, path); // registers interest
    return wireEncode(await this.authority.read(path, wireDecode(fallback)));
  }

  /** One-shot read WITHOUT subscribing (the enumeration primitive). */
  async readOnce(path: string[], fallback: string): Promise<string> {
    return wireEncode(await this.authority.read(path, wireDecode(fallback)));
  }

  async writeMain(path: string[], value: unknown): Promise<void> {
    await this.authority.write(path, value);
  }

  /** Merge a key-level patch and broadcast to every OTHER subscriber. Returns
   *  the merged document (the origin window reconciles its last-acked snapshot
   *  against it). */
  async patch(wc: WebContents, path: string[], ops: string): Promise<string> {
    if (wc.isDestroyed()) throw new Error("Store writer has closed.");
    const decoded = wireDecode<readonly PatchOp[]>(ops);
    return wireEncode(await this.authority.patch(path, decoded, this.rendererListener(wc, path)));
  }

  clear(wc: WebContents, path: string[]): Promise<void> {
    if (wc.isDestroyed()) return Promise.reject(new Error("Store writer has closed."));
    return this.authority.clear(path, this.originListener(wc, path)).then(() => undefined);
  }

  list(path: string[]): Promise<string[]> {
    return this.authority.list(...path);
  }

  async clearPreferences(namespaces: readonly (readonly string[])[]): Promise<void> {
    for (const root of namespaces) await this.authority.clearNamespace(root);
  }

  /** Drop every subscription a closed window held. */
  dropRenderer(wcId: number): void {
    const client = this.renderers.get(wcId);
    if (!client) return;
    for (const { unsub } of client.subs.values()) unsub();
    this.renderers.delete(wcId);
  }

  /** The stable listener for (window, path) — memoized so it can be passed as
   *  `except` on that window's own writes (echo-skip). Auto-cleans on the
   *  window's `destroyed`. */
  private rendererListener(wc: WebContents, path: string[]): StoreListener {
    const id = wc.id;
    let client = this.renderers.get(id);
    if (!client) {
      client = { subs: new Map() };
      this.renderers.set(id, client);
      wc.once("destroyed", () => this.dropRenderer(id));
    }
    const key = keyOf(path);
    let entry = client.subs.get(key);
    if (!entry) {
      // Pushes cross ipc wire-encoded too (symmetric with read/patch).
      const listener: StoreListener = (value) => this.sendChanged(wc, path, wireEncode(value));
      entry = { listener, unsub: this.authority.subscribe(path, listener) };
      client.subs.set(key, entry);
    }
    return entry.listener;
  }

  /** The existing listener for (window, path) without creating one — used as
   *  `except` on `clear`, where a window that never subscribed simply has no
   *  echo to skip. */
  private originListener(wc: WebContents, path: string[]): StoreListener | undefined {
    return this.renderers.get(wc.id)?.subs.get(keyOf(path))?.listener;
  }

  // ---- Child-process (parentPort) surface ---------------------------------

  /** Attach one child process (an orchestrator instance or the probe). `send`
   *  posts a server message to the child's `parentPort`. Returns the handler for
   *  the child's `store:*` messages + a `detach` to call on the child's exit. */
  attachProcess(send: (msg: StoreServerMessage) => void): {
    handleMessage: (msg: StoreClientMessage) => void;
    detach: () => void;
  } {
    const subs = new Map<string, { listener: StoreListener; unsub: () => void }>();
    const directories = new Map<string, () => void>();
    let detached = false;
    const ensureSub = (path: string[]): StoreListener => {
      const key = keyOf(path);
      let entry = subs.get(key);
      if (!entry) {
        const listener: StoreListener = (value) =>
          send({ type: "store:changed", path, value: wireEncode(value) });
        entry = { listener, unsub: this.authority.subscribe(path, listener) };
        subs.set(key, entry);
      }
      return entry.listener;
    };

    const handleMessage = (msg: StoreClientMessage): void => {
      if (detached) return;
      if (msg.type === "store:subscribe") {
        const { path } = msg;
        if (!msg.directory) ensureSub(path);
        else if (!directories.has(keyOf(path))) {
          directories.set(keyOf(path), this.authority.subscribeDirectory(path, () =>
            send({ type: "store:changed", path, directory: true })));
        }
        return;
      }
      if (msg.type !== "store:req") return;
      const { reqId, op, path } = msg;
      // A child never receives a broadcast for its OWN write — pass its own
      // listener (if it has one) as `except`.
      const except = subs.get(keyOf(path))?.listener;
      const run = async (): Promise<unknown> => {
        switch (op) {
          case "read":
            ensureSub(path);
            return this.authority.read(path, wireDecode(msg.fallback));
          case "read-once":
            return this.authority.read(path, wireDecode(msg.fallback));
          case "write":
            return this.authority.write(path, wireDecode(msg.value), except);
          case "update":
            return this.authority.update(
              path,
              wireDecode<Record<string, unknown>>(msg.patch) ?? {},
              except,
            );
          case "clear":
            return this.authority.clear(path, except);
          case "list":
            return this.authority.list(...path);
          default:
            throw new Error(`unknown store op: ${String(op)}`);
        }
      };
      run().then(
        (value) => {
          if (!detached) send({ type: "store:res", reqId, ok: true, value: wireEncode(value) });
        },
        (error) => {
          if (!detached) send({ type: "store:res", reqId, ok: false, error: String(error) });
        },
      );
    };

    const detach = (): void => {
      detached = true;
      for (const { unsub } of subs.values()) unsub();
      subs.clear();
      for (const unsubscribe of directories.values()) unsubscribe();
      directories.clear();
    };

    return { handleMessage, detach };
  }
}
