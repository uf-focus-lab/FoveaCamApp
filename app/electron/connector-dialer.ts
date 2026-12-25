// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The peers the app connects to. It only opens sockets and keeps trying; the hub runs the
// session on each socket exactly as on one that an accessory opened.
// spec: docs/spec/orchestration/connector.md#dial

import type { OperationLog, OperationRecord } from "../lib/connector/log";
import { ConnectorError, type ConnectorDial } from "../lib/connector/types";

const OPEN_MS = 5_000;
const HELLO_MS = 5_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** Close code of a connection that a newer one with the same name replaced. */
export const REPLACED = 4000;
export const DIAL_OPERATION = "connector:dial";

export interface DialSocket {
  on(kind: "open", listener: () => void): void;
  on(kind: "error", listener: (error: Error) => void): void;
  on(kind: "close", listener: (code: number) => void): void;
  on(kind: "unexpected-response", listener: (request: unknown, response: { statusCode?: number }) => void): void;
  terminate(): void;
}

/** What the hub tells a dial about the session on its socket. */
export interface DialedSession {
  readonly url: string;
  joined(name: string, kind: string): void;
  /** The peer never got a name: it is no connector, or its name is refused. */
  refused(error: ConnectorError): void;
  /** Another connection took the peer's name. */
  replaced(): void;
}

export interface DialerDeps<Socket extends DialSocket> {
  open(url: string, timeoutMs: number): Socket;
  /** Runs the session; called once the socket is open. */
  accept(socket: Socket, session: DialedSession): void;
  log: OperationLog;
  who: string;
  changed(): void;
}

class Dial<Socket extends DialSocket> {
  state: ConnectorDial["state"] = "idle";
  fault: ConnectorError | null = null;
  name: string | null = null;
  private socket: Socket | null = null;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The name another peer took from it. */
  lostName: string | null = null;

  constructor(readonly url: string, private readonly deps: DialerDeps<Socket>) {}

  start(): void {
    clearTimeout(this.timer);
    if (this.socket) return;
    // A failing dial stays `error` while it tries again, and only a new outcome is logged.
    const repeated = this.fault;
    if (!repeated) this.state = "connecting";
    const { log, who } = this.deps;
    const begin = () => log.start(who, DIAL_OPERATION, { url: this.url });
    let record: OperationRecord | null = repeated ? null : begin();
    let refusal: ConnectorError | null = null;
    let greeted = false, taken = false;

    const socket = this.socket = this.deps.open(this.url, OPEN_MS);
    socket.on("open", () => {
      if (this.socket !== socket) return;
      record?.acked();
      this.timer = setTimeout(() => {
        refusal ??= new ConnectorError("no_hello", `Connected, but no hello within ${HELLO_MS} ms.`);
        socket.terminate();
      }, HELLO_MS);
      this.deps.accept(socket, {
        url: this.url,
        joined: (name, kind) => {
          if (this.socket !== socket) return;
          clearTimeout(this.timer);
          greeted = true;
          this.failures = 0;
          Object.assign(this, { state: "connected", fault: null, name });
          (record ?? begin()).done({ name, kind });
          record = null;
          this.deps.changed();
        },
        replaced: () => { taken = true; },
        refused: (error) => { refusal ??= error; socket.terminate(); },
      });
    });
    socket.on("unexpected-response", (_request, { statusCode }) => {
      refusal ??= new ConnectorError("not_a_connector", `The server answers HTTP ${statusCode}, not a connector.`);
      socket.terminate();
    });
    socket.on("error", (error) => { refusal ??= new ConnectorError("unreachable", error.message || "The connection failed."); });
    socket.on("close", (code) => {
      if (this.socket !== socket) return;
      this.socket = null;
      const fault = taken || code === REPLACED ? new ConnectorError("replaced", "A newer connection with the same name took over.")
        : greeted ? new ConnectorError("closed", `${this.name} closed the connection.`)
        : refusal ?? new ConnectorError("unreachable", "The connection closed before it was ready.");
      if (greeted || fault.code !== repeated?.code) (record ?? begin()).fail(fault);
      this.lostName = fault.code === "replaced" ? this.name : null;
      this.end("error", fault);
      // Two peers with one name would otherwise replace each other forever.
      if (fault.code === "replaced") return;
      this.timer = setTimeout(() => this.start(), Math.min(FIRST_RETRY_MS * 2 ** this.failures++, MAX_RETRY_MS));
      this.timer.unref();
    });
    this.deps.changed();
  }

  stop(): void {
    const { socket } = this;
    this.socket = null;
    this.failures = 0;
    this.end("idle", null);
    socket?.terminate();
  }

  /** Try now, whatever it waits for. */
  retry(): void {
    if (this.socket) return;
    this.failures = 0;
    this.fault = null;
    this.start();
  }

  private end(state: ConnectorDial["state"], fault: ConnectorError | null): void {
    clearTimeout(this.timer);
    Object.assign(this, { state, fault, name: null });
    this.deps.changed();
  }
}

export class ConnectorDialer<Socket extends DialSocket> {
  private readonly wanted = new Map<ConnectorDial["owner"], readonly string[]>();
  private readonly dials = new Map<string, Dial<Socket>>();
  private on = false;

  constructor(private readonly deps: DialerDeps<Socket>) {}

  /** `owner`'s whole list, replacing its previous one. */
  want(owner: ConnectorDial["owner"], urls: readonly string[]): void {
    this.wanted.set(owner, urls);
    const all = new Set([...this.wanted.values()].flat());
    for (const [url, dial] of this.dials) if (!all.has(url)) { this.dials.delete(url); dial.stop(); }
    for (const url of all) {
      if (this.dials.has(url)) continue;
      const dial = new Dial(url, this.deps);
      this.dials.set(url, dial);
      if (this.on) dial.start();
    }
    this.deps.changed();
  }

  /** Dial all, or close all. */
  run(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    for (const dial of this.dials.values()) if (on) dial.start(); else dial.stop();
  }

  retry(url: string): void {
    if (this.on) this.dials.get(url)?.retry();
  }

  /** The peer called `name`, dialled at `from` or not dialled, left: a dial it had replaced takes the name back. */
  freed(name: string, from: string | null): void {
    for (const { lostName, url } of this.dials.values()) if (lostName === name && url !== from) this.retry(url);
  }

  states(): ConnectorDial[] {
    return [...this.dials.values()].map(({ url, state, fault, name }) => ({
      url, state, name,
      owner: this.wanted.get("settings")?.includes(url) ? "settings" : "telecanvas",
      fault: fault && { code: fault.code, message: fault.message },
    }));
  }
}
