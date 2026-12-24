// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The accessory side of the connector for a plain web page. `connector-client.js` is this file
// bundled by `build.mjs`; it defines `globalThis.FoveaConnector`.
// spec: docs/spec/orchestration/connector.md

import { ConnectorEndpoint, pendingCall } from "../../lib/connector/endpoint";
import { connectorJson } from "../../lib/connector/log";
import {
  ConnectorError,
  type CallContext, type CommandList, type ConnectorCommand, type ConnectorFault, type ConnectorMessage, type InvokeOptions, type PendingCall,
} from "../../lib/connector/types";

const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 5_000;
/** The hub closes with this when another client says hello with the same name. */
const REPLACED = 4000;

export interface CommandDefinition extends Partial<Omit<ConnectorCommand, "name">> {
  handler(args: any, context: CallContext): unknown;
}

export interface ClientOptions {
  /** The first part of this accessory's commands: `<name>.<command>`. */
  name: string;
  kind: string;
}

export interface ClientEvents {
  open: void;
  /** `replaced`: another client took the name, so this one stays closed. */
  close: { replaced: boolean };
  /** Every other provider and its commands, after any of them changed. */
  commands: readonly CommandList[];
  /** The hub refused a message, such as a bad name. */
  fault: ConnectorFault;
}

class ConnectorClient {
  private readonly commands = new Map<string, CommandDefinition>();
  private readonly providers = new Map<string, CommandList>();
  private readonly listeners = new Map<keyof ClientEvents, Set<(value: any) => void>>();
  private socket: WebSocket | null = null;
  private endpoint: ConnectorEndpoint | null = null;
  private retryMs = FIRST_RETRY_MS;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(readonly url: string, readonly options: ClientOptions) {
    this.open();
  }

  get connected(): boolean { return this.endpoint !== null; }
  get peers(): readonly CommandList[] { return [...this.providers.values()]; }

  /** Adds or replaces commands; `unavailable: "reason"` lists one that cannot be called now. */
  register(definitions: Record<string, CommandDefinition>): void {
    for (const [name, definition] of Object.entries(definitions)) this.commands.set(name, definition);
    this.announce();
  }

  unregister(...names: string[]): void {
    for (const name of names) this.commands.delete(name);
    this.announce();
  }

  /** Call `<provider>.<command>` and wait for its completion; rejects with `{ code, message }`. */
  invoke(command: string, args?: unknown, options?: InvokeOptions): Promise<any> {
    return this.endpoint?.invoke(command, args, options) ?? Promise.reject(new ConnectorError("peer_gone", "Not connected."));
  }

  /** The same call, for a page that acts between acknowledgement and completion. */
  request(command: string, args?: unknown, options?: InvokeOptions): PendingCall<any> {
    return pendingCall(phased => this.invoke(command, args, phased), options);
  }

  on<K extends keyof ClientEvents>(event: K, listener: (value: ClientEvents[K]) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, set.add(listener));
    return () => set.delete(listener);
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.socket?.close();
  }

  private open(): void {
    const socket = this.socket = new WebSocket(this.url);
    const post = (message: ConnectorMessage) => socket.send(connectorJson(message));
    socket.onopen = () => {
      this.retryMs = FIRST_RETRY_MS;
      this.endpoint = new ConnectorEndpoint(post, ({ command, args }, { ack, signal, progress }) => {
        const definition = this.commands.get(command);
        if (!definition) throw new ConnectorError("unknown_command", `No command ${command}.`);
        ack();
        return definition.handler(args, { signal, progress });
      });
      post({ type: "hello", ...this.options });
      this.announce();
      this.emit("open", undefined);
    };
    socket.onmessage = ({ data }) => this.receive(JSON.parse(data));
    socket.onclose = ({ code }) => {
      const replaced = code === REPLACED;
      const wasOpen = this.endpoint;
      this.endpoint = null;
      wasOpen?.close(new ConnectorError("peer_gone", "The connection closed."));
      this.providers.clear();
      if (wasOpen) {
        this.emit("commands", this.peers);
        this.emit("close", { replaced });
      }
      if (this.stopped || replaced) return;
      this.retryTimer = setTimeout(() => this.open(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    };
  }

  private receive(message: ConnectorMessage): void {
    if (message.type === "hello") return;
    if (message.type === "commands") {
      const { peer, list } = message;
      if (list.length) this.providers.set(peer, { peer, list });
      else this.providers.delete(peer);
      this.emit("commands", this.peers);
    } else if (message.type === "error" && message.id === null) {
      this.emit("fault", { code: message.code, message: message.message });
    } else {
      this.endpoint?.receive(message);
    }
  }

  private announce(): void {
    if (!this.endpoint) return;
    const list = [...this.commands].map(([name, { description, args, result, unavailable = null, moves }]) =>
      ({ name, description, args, result, unavailable, moves }));
    this.socket!.send(connectorJson({ type: "commands", peer: this.options.name, list }));
  }

  private emit<K extends keyof ClientEvents>(event: K, value: ClientEvents[K]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value);
  }
}

export type { ConnectorClient };

/** Connects, and reconnects until `close()`. */
export const connect = (url: string, options: ClientOptions) => new ConnectorClient(url, options);

(globalThis as unknown as { FoveaConnector: object }).FoveaConnector = { connect, ConnectorError };
