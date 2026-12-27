// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The connector hub in MAIN: accessories over WebSocket, app sessions over process
// messages, one dispatcher and one operation log that outlive every app process.
// spec: docs/spec/orchestration/connector.md

import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { agentContracts } from "@lib/agent/contracts";
import { validateSchema } from "../lib/agent/schema";
import { ConnectorDispatcher, type ProviderRoute } from "../lib/connector/dispatcher";
import { ConnectorDialer, REPLACED, type DialedSession, type DialSocket } from "./connector-dialer";
import { ConnectorEndpoint } from "../lib/connector/endpoint";
import { connectorJson, OperationLog } from "../lib/connector/log";
import {
  AGENT_NAME, CONNECTOR_PATH, ConnectorError, connectorError, DEFAULT_CONNECTOR_CONFIG, TARGET_PROVIDER, USER_NAME,
  type AppConnectorMessage, type CommandList, type ConnectorCommand, type ConnectorConfig, type ConnectorMessage,
  type ConnectorState, type InvokeOptions,
} from "../lib/connector/types";
import { parseConnectorMessage, RefusedMessage } from "../lib/connector/validation";
import { type UtilityBinding, utilityAddresses } from "./utility-http-access";

const PING_MS = 10_000;
const HTTP_ACTIVE_MS = 10_000;
const STATE_PUSH_MS = 100;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_UNSENT_BYTES = 16 * 1024 * 1024;
export const HUB_NAME = "foveacam";
/** Whatever their case. The operator and the Agent go by the last two in what people read. */
const RESERVED = [HUB_NAME, TARGET_PROVIDER, USER_NAME, AGENT_NAME, "operator", "session"];

interface WsSocket extends DialSocket {
  readyState: number;
  bufferedAmount: number;
  on: DialSocket["on"] & {
    (kind: "message", listener: (data: Buffer, binary: boolean) => void): void;
    (kind: "pong", listener: () => void): void;
  };
  send(text: string): void;
  ping(): void;
  close(code: number, reason: string): void;
}
interface WsOptions { maxPayload: number; perMessageDeflate: false }
interface WsModule {
  WebSocketServer: new (options: WsOptions & { noServer: true }) => {
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, callback: (ws: WsSocket) => void): void;
  };
  WebSocket: new (url: string, options: WsOptions & { handshakeTimeout: number }) => WsSocket;
}
const { WebSocketServer, WebSocket } = createRequire(import.meta.url)("ws") as WsModule;
const WS_OPTIONS: WsOptions = { maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false };
const WS_OPEN = 1;

/** An accessory or an app session: it can be called, and it can call. */
class Participant implements ProviderRoute {
  readonly endpoint: ConnectorEndpoint;

  constructor(
    readonly name: string,
    readonly goneCode: ProviderRoute["goneCode"],
    dispatcher: ConnectorDispatcher,
    post: (message: ConnectorMessage) => void,
  ) {
    this.endpoint = new ConnectorEndpoint(post, ({ command, args, ackMs, doneMs }, { signal, ack, progress }) =>
      dispatcher.invoke(name, command, args, { ackMs, doneMs, signal, onAck: ack, onProgress: progress }));
  }

  call(command: string, args: unknown, { by, ...options }: InvokeOptions): Promise<unknown> {
    return this.endpoint.invoke(command, args, this.goneCode === "app_closed" ? { ...options, by } : options);
  }
}

interface Peer {
  participant: Participant;
  ws: WsSocket;
  kind: string;
  address: string;
  /** null = it connected by itself. */
  dialed: DialedSession | null;
  connectedAt: number;
}

type AppPost = (message: AppConnectorMessage) => void;

const runnable = (args: ConnectorCommand["args"]): boolean => {
  try { return validateSchema(args ?? true, undefined) === null; } catch { return false; }
};

const summarize = ({ peer, list }: CommandList, stopping: Set<string>) =>
  list.map(({ name, description, unavailable, moves, args }) =>
    ({ name, description, unavailable: stopping.has(`${peer}.${name}`) ? "stopped, has not returned yet" : unavailable, moves, runnable: runnable(args) }));

export class ConnectorHub {
  readonly log = new OperationLog();
  readonly dispatcher = new ConnectorDispatcher(this.log, (list, route) => this.publish(list, route), () => this.changed());
  private readonly wss = new WebSocketServer({ noServer: true, ...WS_OPTIONS });
  private readonly dialer: ConnectorDialer<WsSocket>;
  private readonly peers = new Map<string, Peer>();
  private readonly apps = new Set<AppPost>();
  private readonly stateListeners = new Set<(state: ConnectorState) => void>();
  private readonly listListeners = new Set<(changed: CommandList) => void>();
  private listener: { config: ConnectorConfig; binding: UtilityBinding | null; error: string | null } =
    { config: DEFAULT_CONNECTOR_CONFIG, binding: null, error: null };
  private code = false;
  private lastTrafficAt: number | null = null;
  private lastHttpAt = -Infinity;
  private httpTimer: ReturnType<typeof setTimeout> | undefined;
  private pushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.log.subscribe(() => this.noteTraffic());
    this.dialer = new ConnectorDialer({
      open: (url, handshakeTimeout) => new WebSocket(url, { ...WS_OPTIONS, handshakeTimeout }),
      accept: (ws, session) => {
        this.send(ws, { type: "hello", name: HUB_NAME, kind: "app" });
        this.accept(ws, new URL(session.url).host, session);
      },
      log: this.log, who: HUB_NAME, changed: () => this.changed(),
    });
  }

  /** The connector is on while it listens, and only then it dials. */
  setListener(config: ConnectorConfig, binding: UtilityBinding | null, error: string | null): void {
    this.listener = { config, binding, error };
    this.dialer.want("settings", config.dial);
    this.dialer.run(!!binding);
    this.changed();
  }

  /** Whether the token-guarded part of the Agent API is on; the state only shows it. */
  setCode(on: boolean): void {
    if (this.code === on) return;
    this.code = on;
    this.changed();
  }

  /** The TeleCanvas server to dial beside the settings' own list. */
  dialTeleCanvas(url: string | null): void {
    this.dialer.want("telecanvas", url ? [url] : []);
  }

  redial(url: string): void {
    this.dialer.retry(url);
  }

  /** Fires whenever a provider's list was replaced or dropped. */
  onList(listener: (changed: CommandList) => void): () => void {
    this.listListeners.add(listener);
    return () => this.listListeners.delete(listener);
  }

  state(): ConnectorState {
    const { config, binding, error } = this.listener;
    const active = this.peers.size > 0 || Date.now() - this.lastHttpAt < HTTP_ACTIVE_MS;
    const stopping = this.dispatcher.stopping();
    const commands = new Map(this.dispatcher.lists().map(list => [list.peer, summarize(list, stopping)]));
    return {
      config, error, code: this.code,
      activity: !binding ? "disabled" : active ? "active" : "idle",
      lastTrafficAt: this.lastTrafficAt,
      urls: binding ? utilityAddresses(binding.lan).map(host => `ws://${host}:${binding.port}${CONNECTOR_PATH}`) : [],
      peers: [...this.peers.values()].map(({ participant: { name }, kind, address, dialed, connectedAt }) =>
        ({ name, kind, address, dial: dialed?.url ?? null, connectedAt, commands: commands.get(name) ?? [] })),
      dials: this.dialer.states(),
      apps: [...commands].filter(([name]) => !this.peers.has(name)).map(([name, commands]) => ({ name, commands })),
    };
  }

  onState(listener: (state: ConnectorState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  noteHttp(): void {
    this.lastHttpAt = Date.now();
    clearTimeout(this.httpTimer);
    this.httpTimer = setTimeout(() => this.changed(), HTTP_ACTIVE_MS);
    this.httpTimer.unref();
    this.noteTraffic();
  }

  private noteTraffic(): void {
    this.lastTrafficAt = Date.now();
    this.changed();
  }

  private changed(): void {
    this.pushTimer ??= setTimeout(() => {
      this.pushTimer = undefined;
      const state = this.state();
      for (const listener of this.stateListeners) listener(state);
    }, STATE_PUSH_MS);
    this.pushTimer.unref();
  }

  /** Accessories see every other provider; apps see accessories only. */
  private publish(changed: CommandList, route: ProviderRoute): void {
    const message: ConnectorMessage = { type: "commands", ...changed };
    for (const { participant, ws } of this.peers.values()) if (participant !== route) this.send(ws, message);
    if (route.goneCode === "peer_gone") for (const post of this.apps) post({ type: "connector", session: null, message });
    for (const listener of this.listListeners) listener(changed);
    this.changed();
  }

  // ---- Accessories -----------------------------------------------------------

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws, req.socket.remoteAddress ?? ""));
  }

  /** The session on one open socket, whichever side opened it. */
  private accept(ws: WsSocket, address: string, dialed: DialedSession | null = null): void {
    let peer: Peer | null = null;
    let heard = true;
    const refuse = (error: unknown) => {
      const { code, message } = connectorError(error);
      if (dialed && !peer) return dialed.refused(code === "bad_message" ? new ConnectorError("not_a_connector", "The server does not speak the connector's protocol.") : connectorError(error));
      this.send(ws, { type: "error", id: error instanceof RefusedMessage ? error.id : null, code, message } as ConnectorMessage);
    };
    const ping = setInterval(() => {
      if (!heard) return ws.terminate();
      heard = false;
      ws.ping();
    }, PING_MS);
    ws.on("pong", () => { heard = true; });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearInterval(ping);
      if (!peer) return;
      this.leave(peer);
      this.dialer.freed(peer.participant.name, dialed?.url ?? null);
    });
    ws.on("message", (data) => {
      // A socket the hub has closed, such as a replaced accessory's, still delivers what was in flight.
      if (ws.readyState !== WS_OPEN) return;
      heard = true;
      this.noteTraffic();
      try {
        const message = parseConnectorMessage(data.toString("utf8"));
        if (message.type === "hello") {
          if (peer) this.leave(peer);
          peer = null;
          peer = this.join(ws, message.name, message.kind, address, dialed);
          dialed?.joined(message.name, message.kind);
        } else if (dialed && !peer && message.type === "error") dialed.refused(connectorError(message));
        else if (!peer) throw new ConnectorError("bad_message", "Send hello first.");
        else if (message.type === "commands") this.dispatcher.register(peer.participant.name, peer.participant, message.list);
        else if (message.type !== "error" || message.id !== null) peer.participant.endpoint.receive(message);
      } catch (error) {
        refuse(error);
      }
    });
  }

  private join(ws: WsSocket, name: string, kind: string, address: string, dialed: DialedSession | null): Peer {
    if (RESERVED.includes(name.toLowerCase()) || Object.hasOwn(agentContracts(), name))
      throw new ConnectorError("bad_name", `${name} is reserved for FoveaCam.`);
    const old = this.peers.get(name);
    if (old) {
      this.leave(old);
      old.dialed?.replaced();
      old.ws.close(REPLACED, "Replaced by a new hello with the same name");
    }
    const participant = new Participant(name, "peer_gone", this.dispatcher, message => this.send(ws, message));
    const peer: Peer = { participant, ws, kind, address, dialed, connectedAt: Date.now() };
    this.peers.set(name, peer);
    // Whoever opens the connection says hello first.
    if (!dialed) this.send(ws, { type: "hello", name: HUB_NAME, kind: "app" });
    for (const list of this.dispatcher.lists()) this.send(ws, { type: "commands", ...list });
    this.dispatcher.register(name, participant, []);
    return peer;
  }

  private leave(peer: Peer): void {
    const { participant } = peer;
    if (this.peers.get(participant.name) !== peer) return;
    this.peers.delete(participant.name);
    this.dispatcher.drop(participant.name, participant);
    participant.endpoint.close(new ConnectorError("peer_gone", `${participant.name} disconnected.`));
  }

  /** An accessory that stops reading is disconnected. */
  private send(ws: WsSocket, message: ConnectorMessage): void {
    const text = connectorJson(message);
    if (ws.readyState !== WS_OPEN) return;
    if (ws.bufferedAmount > MAX_UNSENT_BYTES) return ws.terminate();
    ws.send(text);
  }

  // ---- App processes ---------------------------------------------------------

  /** Attach one app process; feed its messages to `receive` and `dispose` on exit. */
  attachApp(post: AppPost): { receive(data: unknown): boolean; dispose(): void } {
    const sessions = new Map<string, Participant>();
    const participant = (session: string) => {
      let found = sessions.get(session);
      if (!found) {
        found = new Participant(session, "app_closed", this.dispatcher, message => post({ type: "connector", session, message }));
        sessions.set(session, found);
      }
      return found;
    };
    this.apps.add(post);
    for (const { participant: { name } } of this.peers.values())
      for (const list of this.dispatcher.lists().filter(({ peer }) => peer === name))
        post({ type: "connector", session: null, message: { type: "commands", ...list } });
    return {
      receive: (data) => {
        const envelope = data as AppConnectorMessage | null;
        if (envelope?.type !== "connector") return false;
        const { session, message } = envelope;
        if (session === null || message.type === "hello" || message.type === "error" && message.id === null) return true;
        const route = participant(session);
        if (message.type !== "commands") route.endpoint.receive(message);
        else if (message.list.length) this.dispatcher.register(session, route, message.list);
        else this.dispatcher.drop(session, route);
        return true;
      },
      dispose: () => {
        this.apps.delete(post);
        for (const [name, route] of sessions) {
          this.dispatcher.drop(name, route);
          route.endpoint.close(new ConnectorError("app_closed", `${name} closed.`));
        }
      },
    };
  }
}
