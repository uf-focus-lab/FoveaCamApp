// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MAIN's config-store authority and its two client transports: renderer windows over
// ipcMain (subscriptions drop with the webContents) and child processes over parentPort.
// Both are served by the same `serveStoreClient`, so neither is echoed its own writes.
// spec: docs/spec/application/windows.md#config-store

import type { WebContents } from "electron";
import {
  createStoreAuthority,
  serveStoreClient,
  type StoreConnection,
  type StoreFsBackend,
  type StoreListener,
} from "@lib/store-authority";
import { wireDecode, wireEncode } from "@lib/store-codec";
import type { StoreClientMessage, StoreServerMessage } from "@lib/store-client";
import * as fsStore from "../orchestrator/store.js";

/** Push a wire-encoded `store:changed` to one window. */
export type SendChanged = (wc: WebContents, path: string[], value: string) => void;

type WindowClient = StoreConnection & { close(): void };

export class StoreMain {
  private readonly authority;
  private readonly windows = new Map<number, WindowClient>();

  constructor(
    private readonly sendChanged: SendChanged,
    fs: StoreFsBackend = fsStore,
  ) {
    this.authority = createStoreAuthority(fs);
  }

  private window(wc: WebContents): WindowClient {
    if (wc.isDestroyed()) throw new Error("Store window has closed.");
    let client = this.windows.get(wc.id);
    if (!client) {
      const id = wc.id;
      client = serveStoreClient(this.authority, (path, value) =>
        this.sendChanged(wc, path, wireEncode(value)));
      this.windows.set(id, client);
      wc.once("destroyed", () => this.dropRenderer(id));
    }
    return client;
  }

  private async windowRequest(wc: WebContents, op: "read" | "patch", path: string[], payload: string): Promise<string> {
    return wireEncode(await this.window(wc).request(op, path, wireDecode(payload)));
  }

  /** Read a document and subscribe the window to its changes. */
  read(wc: WebContents, path: string[], fallback: string): Promise<string> {
    return this.windowRequest(wc, "read", path, fallback);
  }

  async readOnce(path: string[], fallback: string): Promise<string> {
    return wireEncode(await this.authority.read(path, wireDecode(fallback)));
  }

  /** Merge wire-encoded ops; resolves to the merged document. */
  patch(wc: WebContents, path: string[], ops: string): Promise<string> {
    return this.windowRequest(wc, "patch", path, ops);
  }

  async clear(wc: WebContents, path: string[]): Promise<void> {
    await this.window(wc).request("clear", path);
  }

  list(path: string[]): Promise<string[]> {
    return this.authority.list(...path);
  }

  /** Main's own reads. */
  readonly reader = {
    list: (...path: string[]): Promise<string[]> => this.authority.list(...path),
    read: async <T>(path: string | string[], fallback: T): Promise<T> => (await this.authority.read([path].flat(), fallback)) as T,
  };

  /** Main's own whole-document write. */
  async write(path: string[], value: unknown): Promise<void> {
    await this.authority.patch(path, [{ replace: value }]);
  }

  /** Main's own write of one key. */
  async setKey(path: string[], key: string, value: unknown): Promise<void> {
    await this.authority.patch(path, [{ key, value }]);
  }

  /** Main's own subscriber: `listener` gets the current document, then every change. */
  async watch<T>(path: string[], fallback: T, listener: (value: T | undefined) => void): Promise<() => void> {
    const unsubscribe = this.authority.subscribe(path, listener as StoreListener);
    listener(await this.authority.read(path, fallback));
    return unsubscribe;
  }

  async clearPreferences(namespaces: readonly (readonly string[])[]): Promise<void> {
    for (const root of namespaces) await this.authority.clearNamespace(root);
  }

  dropRenderer(wcId: number): void {
    this.windows.get(wcId)?.close();
    this.windows.delete(wcId);
  }

  /** Serve one child process; call `detach` when it exits. */
  attachProcess(send: (msg: StoreServerMessage) => void): {
    handleMessage: (msg: StoreClientMessage) => void;
    detach: () => void;
  } {
    let detached = false;
    const client = serveStoreClient(this.authority, (path, value, directory) =>
      send(directory
        ? { type: "store:changed", path, directory: true }
        : { type: "store:changed", path, value: wireEncode(value) }));
    return {
      handleMessage: (msg) => {
        if (detached) return;
        if (msg.type === "store:subscribe") return client.subscribe(msg.path, msg.directory === true);
        const { reqId } = msg;
        const payload = msg.payload === undefined ? undefined : wireDecode(msg.payload);
        client.request(msg.op, msg.path, payload).then(
          (value) => !detached && send({ type: "store:res", reqId, ok: true, value: wireEncode(value) }),
          (error) => !detached && send({ type: "store:res", reqId, ok: false, error: String(error) }),
        );
      },
      detach: () => {
        detached = true;
        client.close();
      },
    };
  }
}
