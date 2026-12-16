import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { TELEMETRY_AUTH_PATH, type TelemetryAuthInfo } from "../lib/telemetry/pairing-protocol";
import type { TelemetryEvent, TelemetryJson, TelemetryPairedClient, TelemetryPeer, TelemetrySource, TelemetryUpdate } from "../lib/telemetry/types";
import {
  MAX_TELEMETRY_BYTES, MAX_TELEMETRY_PAGE, MAX_TELEMETRY_RESULT_BYTES, TelemetryError, matchesTelemetryFilter,
  telemetryRecord, validateTelemetryQuery, validateTelemetryTopic,
} from "../lib/telemetry/validation";
import { TELEMETRY_RETENTION, TelemetryStore } from "./telemetry-store";
import type { TelemetryPairing } from "./telemetry-pairing";

export const TELEMETRY_PATH = "/telemetry";
const MAX_PEERS = 32;
const MAX_EVENT_COUNT = 500;
const MAX_DETAIL_BYTES = 4 * 1024 * 1024;
const MAX_WS_QUEUE = 3 * 1024 * 1024;
const MAX_AUTH_BODY = 4 * 1024;

interface WsSocket {
  readyState: number;
  bufferedAmount: number;
  on(kind: "message", listener: (data: Buffer, binary: boolean) => void): void;
  on(kind: "close" | "error" | "pong", listener: () => void): void;
  send(text: string, callback: (error?: Error) => void): void;
  ping(): void;
  close(code: number, reason: string): void;
  terminate(): void;
}
type WsConstructor = new (options: { noServer: true; maxPayload: number; perMessageDeflate: false }) => {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, callback: (ws: WsSocket) => void): void;
};
const { WebSocketServer } = createRequire(import.meta.url)("ws") as { WebSocketServer: WsConstructor };

interface PeerState {
  info: Omit<TelemetryPeer, "authenticated" | "authenticationRequired">;
  ws: WsSocket;
  client?: TelemetryPairedClient;
  authTimer?: ReturnType<typeof setTimeout>;
  closing: boolean;
  missedPong: boolean;
  unsubscribe?: () => void;
}

type Traffic = Omit<TelemetryEvent, "seq" | "at" | "hasData">;
type CorrelationId = string | number;

function clientContext(client: TelemetryPairedClient | undefined) {
  return client ? { clientId: client.id, clientName: client.name } : {};
}

function sourceFor(req: IncomingMessage): TelemetrySource {
  return {
    transport: "http",
    ...(req.socket.remoteAddress ? { peer: req.socket.remoteAddress } : {}),
    ...(req.headers.origin === undefined ? {} : { origin: req.headers.origin }),
  };
}

function readError(error: unknown): { status: number; error: { code: string; message: string } } {
  return error instanceof TelemetryError
    ? { status: error.status, error: { code: error.code, message: error.message } }
    : { status: 500, error: { code: "internal_error", message: "Telemetry request failed" } };
}

export function telemetryReply(res: ServerResponse, status: number, body?: unknown): void {
  const data = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

/** Use the raw path before URL normalization, so empty and dot segments cannot alias a topic. */
function topicFrom(req: IncomingMessage): string | null {
  const path = req.url?.split("?", 1)[0] ?? "";
  if (path === TELEMETRY_PATH || path === TELEMETRY_PATH + "/") return null;
  if (!path.startsWith(TELEMETRY_PATH + "/")) throw new TelemetryError("invalid_path", "Expected a telemetry topic");
  try { return validateTelemetryTopic(path.slice(TELEMETRY_PATH.length + 1).split("/").map(part => {
    const decoded = decodeURIComponent(part);
    if (decoded.includes("/")) throw new Error("Encoded slash");
    return decoded;
  }).join("/")); }
  catch { throw new TelemetryError("invalid_topic", "Invalid telemetry topic"); }
}

async function readBody(req: IncomingMessage, maxBytes = MAX_TELEMETRY_BYTES): Promise<unknown> {
  if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
    throw new TelemetryError("invalid_content_type", "Expected application/json", 415);
  const tooLarge = () => new TelemetryError("body_too_large", `Body exceeds ${maxBytes / 1024} KiB`, 413);
  if (Number(req.headers["content-length"]) > maxBytes) {
    req.resume();
    throw tooLarge();
  }
  // A body rejection must leave the response socket available to return a 413.
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cleanup = () => {
      req.off("data", read);
      req.off("end", finish);
      req.off("error", fail);
      req.off("aborted", abort);
    };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const abort = () => fail(new TelemetryError("body_aborted", "Request body was interrupted"));
    const finish = () => {
      cleanup();
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
        resolve(JSON.parse(text));
      } catch { reject(new TelemetryError("invalid_json", "Expected valid UTF-8 JSON")); }
    };
    const read = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(tooLarge());
        req.resume();
      } else chunks.push(chunk);
    };
    req.on("data", read).once("end", finish).once("error", fail).once("aborted", abort);
  });
}

function queryFrom(search: URLSearchParams) {
  const raw: Record<string, unknown> = Object.create(null);
  for (const [key, value] of search) {
    if (Object.hasOwn(raw, key)) throw new TelemetryError("invalid_query", "Repeated query option");
    switch (key) {
      case "view":
      case "order":
      case "epoch": raw[key] = value; break;
      case "limit":
      case "cursor":
      case "after":
      case "through": raw[key] = /^\d+$/.test(value) ? Number(value) : NaN; break;
      case "where":
        try { raw.where = JSON.parse(value); }
        catch { throw new TelemetryError("invalid_filter", "Expected a JSON filter array"); }
        break;
      default: throw new TelemetryError("invalid_query", "Unknown query option");
    }
  }
  const { view, ...query } = raw;
  if (view !== undefined && view !== "latest" && view !== "history")
    throw new TelemetryError("invalid_view", "Expected latest or history");
  return { view, query: validateTelemetryQuery(query) };
}

export class TelemetryHttp {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_TELEMETRY_BYTES, perMessageDeflate: false });
  private readonly clients = new Set<PeerState>();
  private readonly events: TelemetryEvent[] = [];
  private readonly details = new Map<number, string>();
  private detailBytes = 0;
  private eventSeq = 0;
  private connectionSeq = 0;

  constructor(
    readonly store: TelemetryStore,
    private readonly pairing: TelemetryPairing,
    private readonly trustLan: () => boolean,
  ) {}

  peers(): TelemetryPeer[] {
    return [...this.clients].map(peer => ({
      ...peer.info, ...clientContext(peer.client), authenticated: !!peer.client,
      authenticationRequired: !this.trustLan(),
    }));
  }
  log(): TelemetryEvent[] { return [...this.events].reverse(); }
  eventDetail(seq: number): TelemetryJson | null {
    const text = this.details.get(seq);
    return text === undefined ? null : JSON.parse(text) as TelemetryJson;
  }

  record(traffic: Traffic, data?: unknown): void {
    const seq = ++this.eventSeq;
    const text = data === undefined ? undefined : JSON.stringify(data);
    const bytes = text === undefined ? 0 : Buffer.byteLength(text);
    const hasData = text !== undefined && bytes <= MAX_DETAIL_BYTES;
    if (hasData) {
      this.details.set(seq, text!);
      this.detailBytes += bytes;
    }
    const event = Object.freeze({ ...traffic, at: Date.now(), seq, ...(hasData ? { hasData } : {}) });
    this.events.push(event);
    if (this.events.length > MAX_EVENT_COUNT) this.forgetDetail(this.events.shift()!.seq);
    while (this.detailBytes > MAX_DETAIL_BYTES) this.forgetDetail(this.details.keys().next().value!);
  }

  private forgetDetail(seq: number): void {
    const value = this.details.get(seq);
    if (value !== undefined) {
      this.detailBytes -= Buffer.byteLength(value);
      this.details.delete(seq);
    }
  }

  private authorize(req: IncomingMessage): TelemetryPairedClient | undefined {
    if (this.trustLan()) return;
    const auth = req.headers.authorization;
    return this.pairing.authenticate(auth?.startsWith("Bearer ") ? auth.slice(7) : undefined);
  }

  private checkUrl(url: URL): void {
    if (url.searchParams.has("token") || url.searchParams.has("access_token"))
      throw new TelemetryError("url_token_forbidden", "Send a session token in the bearer header or first WebSocket message");
  }

  private async handleAuthentication(route: string, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (url.search) throw new TelemetryError("invalid_query", "Telemetry authentication does not accept query parameters");
    if (route === "/info") {
      if (req.method !== "GET") throw new TelemetryError("method_not_allowed", "Use GET for telemetry authentication info", 405);
      if (!this.trustLan() && this.pairing.storageError) {
        throw new TelemetryError("pairing_storage_error", this.pairing.storageError, 503);
      }
      const info: TelemetryAuthInfo = { version: 1, serverId: this.pairing.serverId, trustLan: this.trustLan() };
      telemetryReply(res, 200, info);
      return;
    }
    if (!["/pair", "/challenge", "/session"].includes(route)) {
      throw new TelemetryError("not_found", "Unknown telemetry authentication endpoint", 404);
    }
    if (req.method !== "POST") throw new TelemetryError("method_not_allowed", "Use POST for telemetry authentication", 405);
    if (this.trustLan()) throw new TelemetryError("pairing_disabled", "Trust LAN is enabled", 409);
    const data = await readBody(req, MAX_AUTH_BODY);
    if (req.socket.destroyed || res.destroyed) return;
    if (this.trustLan()) throw new TelemetryError("pairing_disabled", "Trust LAN is enabled", 409);
    const reply = route === "/pair" ? this.pairing.request(data, req.socket.remoteAddress ?? "", req.headers.origin ?? null)
      : route === "/challenge" ? this.pairing.challenge(data) : this.pairing.session(data);
    // Authentication exchanges never pass their proof or session data to the traffic log.
    this.record({ direction: "system", transport: "http", op: "auth" + route, peer: req.socket.remoteAddress, origin: req.headers.origin });
    telemetryReply(res, 200, reply);
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const source = sourceFor(req);
    const path = req.url?.split("?", 1)[0] ?? "";
    const authRoute = path === TELEMETRY_AUTH_PATH || path.startsWith(TELEMETRY_AUTH_PATH + "/")
      ? path.slice(TELEMETRY_AUTH_PATH.length) : null;
    let topic: string | null = null;
    let authorized = false;
    let identity = clientContext(undefined);

    const eventSource = { transport: source.transport, peer: source.peer, origin: source.origin };
    const receive = (data?: unknown) => this.record({ direction: "rx", op: method, topic: topic ?? undefined, ...eventSource, ...identity }, data);
    const reply = (status: number, data?: unknown, entrySeq?: number) => {
      if (res.destroyed) return;
      telemetryReply(res, status, data);
      this.record({ direction: "tx", op: method, topic: topic ?? undefined, ...eventSource, ...identity,
        detail: String(status), entrySeq }, data);
    };

    try {
      this.checkUrl(url);
      if (authRoute === null) topic = topicFrom(req);
      if (method === "OPTIONS") {
        const allow = authRoute === null ? topic ? "GET, HEAD, POST, DELETE, OPTIONS" : "GET, OPTIONS"
          : authRoute === "/info" ? "GET, OPTIONS" : "POST, OPTIONS";
        res.setHeader("Allow", allow);
        res.setHeader("Access-Control-Allow-Methods", res.getHeader("Allow")!);
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
        res.setHeader("Vary", "Access-Control-Request-Private-Network");
        if (req.headers["access-control-request-private-network"] === "true") {
          res.setHeader("Access-Control-Allow-Private-Network", "true");
        }
        receive();
        reply(204);
        return;
      }

      if (authRoute !== null) {
        await this.handleAuthentication(authRoute, req, res, url);
        return;
      }

      identity = clientContext(this.authorize(req));
      authorized = true;
      if (!topic) {
        if (method !== "GET") throw new TelemetryError("method_not_allowed", "Use GET for the topic catalog", 405);
        receive();
        reply(200, {
          version: 1, epoch: this.store.epoch, topics: this.store.topics(), retention: TELEMETRY_RETENTION,
          limits: { entryBytes: MAX_TELEMETRY_BYTES, resultBytes: MAX_TELEMETRY_RESULT_BYTES, pageSize: MAX_TELEMETRY_PAGE, wsPeers: MAX_PEERS },
          topicMethods: ["HEAD", "GET", "POST", "DELETE", "OPTIONS"],
          websocketOps: ["auth", "publish", "subscribe", "unsubscribe", "query"],
        });
      } else if (method === "HEAD") {
        receive();
        reply(this.store.exists(topic) ? 200 : 404);
      } else if (method === "GET") {
        const { view, query } = queryFrom(url.searchParams);
        receive({ ...(view ? { view } : {}), query });
        if (view === "latest") {
          const entry = this.store.latest(topic, query);
          if (!entry) throw new TelemetryError("empty_topic", "No matching retained entry", 404);
          reply(200, entry, entry.seq);
        } else reply(200, this.store.query(topic, query));
      } else if (method === "POST") {
        const raw = await readBody(req);
        if (req.socket.destroyed) return;
        identity = clientContext(this.authorize(req));
        const entry = this.store.publish(topic, raw, { ...source, ...identity }, accepted => {
          this.record({ direction: "rx", op: method, topic: topic!, ...eventSource, ...identity, entrySeq: accepted.seq }, {
            payload: accepted.payload, metadata: accepted.metadata, publishedAt: accepted.publishedAt,
          });
        });
        reply(201, entry, entry.seq);
      } else if (method === "DELETE") {
        receive();
        const update = this.store.clear(topic);
        reply(200, update, update.seq);
      } else {
        receive();
        res.setHeader("Allow", "GET, HEAD, POST, DELETE, OPTIONS");
        throw new TelemetryError("method_not_allowed", "Unsupported telemetry method", 405);
      }
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      const failure = readError(error);
      if (authorized) {
        this.record({ direction: "system", op: "http-error", topic: topic ?? undefined, ...eventSource, ...identity, detail: failure.error.code });
      }
      if (failure.status === 413) res.setHeader("Connection", "close");
      reply(failure.status, method === "HEAD" ? undefined : { error: failure.error });
    }
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    try {
      this.checkUrl(url);
      const topic = topicFrom(req);
      if (!topic) throw new TelemetryError("topic_required", "Connect to a telemetry topic", 404);
      if (this.clients.size >= MAX_PEERS) throw new TelemetryError("peer_limit", "Too many telemetry connections", 429);
      this.wss.handleUpgrade(req, socket, head, ws => this.connect(req, ws, topic));
    } catch (error) {
      const { status, error: failure } = readError(error);
      this.record({
        direction: "system", op: "upgrade-rejected", transport: "ws", peer: req.socket.remoteAddress,
        origin: req.headers.origin?.slice(0, 256), detail: failure.code,
      });
      socket.end("HTTP/1.1 " + status + " WebSocket unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
  }

  updateTrust(previous: boolean): void {
    const trusted = this.trustLan();
    if (trusted === previous) return;
    this.pairing.resetSessions();
    for (const peer of this.clients) {
      if (trusted) {
        peer.client = undefined;
        clearTimeout(peer.authTimer);
      } else this.close(peer, 1008, "Authentication now required");
    }
  }

  revokeClient(clientId: string): void {
    for (const peer of this.clients) if (peer.client?.id === clientId) this.close(peer, 1008, "Client approval revoked");
  }

  private connect(req: IncomingMessage, ws: WsSocket, topic: string): void {
    const info = Object.freeze({
      id: String(++this.connectionSeq), topic, connectedAt: Date.now(),
      address: req.socket.remoteAddress ?? "", origin: req.headers.origin ?? null,
    });
    const peer: PeerState = { ws, info, closing: false, missedPong: false };
    this.clients.add(peer);
    this.record({ direction: "system", op: "connect", ...this.peerContext(peer) });
    if (!this.trustLan()) {
      peer.authTimer = setTimeout(() => this.close(peer, 1008, "Authenticate first"), 5000);
      peer.authTimer.unref();
    }
    const heartbeat = setInterval(() => {
      if (peer.missedPong) ws.terminate();
      else if (ws.readyState === 1) { peer.missedPong = true; ws.ping(); }
    }, 30_000);
    heartbeat.unref();
    ws.on("pong", () => { peer.missedPong = false; });
    ws.on("message", (data, binary) => {
      if (peer.closing) return;
      if (binary) { this.close(peer, 1003, "Expected JSONL text"); return; }
      const parts = data.toString("utf8").split("\n", 66);
      const lines = parts.filter(line => line.trim());
      // A capped split with 66 parts always indicates more than 64 lines.
      if (parts.length === 66 || !lines.length || lines.length > 64) {
        this.close(peer, 1008, "Expected 1–64 JSON lines");
        return;
      }
      for (const line of lines) {
        if (peer.closing) break;
        this.message(peer, line);
      }
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearTimeout(peer.authTimer);
      clearInterval(heartbeat);
      peer.unsubscribe?.();
      this.clients.delete(peer);
      this.record({ direction: "system", op: "disconnect", ...this.peerContext(peer) });
    });
  }

  private peerContext(peer: PeerState) {
    const { topic, id: connectionId, address, origin } = peer.info;
    return { topic, connectionId, peer: address, origin: origin ?? undefined, transport: "ws" as const, ...clientContext(peer.client) };
  }

  private close(peer: PeerState, code: number, reason: string): void {
    if (peer.closing) return;
    peer.closing = true;
    peer.unsubscribe?.();
    peer.ws.close(code, reason);
  }

  private send(peer: PeerState, message: unknown, op: string, seq?: number): void {
    if (peer.closing || peer.ws.readyState !== 1) return;
    const text = JSON.stringify(message) + "\n";
    const bytes = Buffer.byteLength(text);
    const context = this.peerContext(peer);
    if (peer.ws.bufferedAmount + bytes > MAX_WS_QUEUE) {
      this.record({ direction: "system", op: "backpressure", ...context });
      peer.closing = true;
      peer.unsubscribe?.();
      peer.ws.terminate();
      return;
    }
    peer.ws.send(text, error => { if (error) peer.ws.terminate(); });
    this.record({ direction: "tx", op, ...context, entrySeq: seq, bytes }, message);
  }

  private message(peer: PeerState, line: string): void {
    const context = this.peerContext(peer);
    const { topic, connectionId, origin } = context;
    let id: CorrelationId | undefined;
    let op = "invalid";
    const authorized = this.trustLan() || (!!peer.client && this.pairing.isApproved(peer.client));
    try {
      let request: unknown;
      try { request = JSON.parse(line); }
      catch { throw new TelemetryError("invalid_json", "Expected a JSON record per line"); }
      if (!telemetryRecord(request) || typeof request.op !== "string")
        throw new TelemetryError("invalid_message", "Expected an object with an op");
      if (request.id !== undefined && !(typeof request.id === "string" && request.id.length <= 128)
        && !(typeof request.id === "number" && Number.isSafeInteger(request.id))) {
        throw new TelemetryError("invalid_id", "Expected a request ID of up to 128 characters or a safe integer");
      }
      id = request.id as CorrelationId | undefined;
      op = request.op;
      if (!authorized && op !== "auth") throw new TelemetryError("unauthorized", "Authenticate in the first JSON line", 401);
      if (op === "auth") {
        this.record({ direction: "rx", op: "auth", ...context }, { op: "auth" });
        if (!this.trustLan()) peer.client = this.pairing.authenticate(request.token);
        clearTimeout(peer.authTimer);
        this.send(peer, { op: "authenticated", id, epoch: this.store.epoch, topic }, "authenticated");
        return;
      }
      const reply = (operation: string, data?: object, seq?: number) =>
        this.send(peer, { op: operation, id, ...data }, operation, seq);
      if (op === "publish") {
        const entry = this.store.publish(topic, request, {
          transport: "ws", peer: context.peer, origin, connectionId, ...clientContext(peer.client),
        }, accepted => {
          this.record({ direction: "rx", op, ...context, entrySeq: accepted.seq, bytes: Buffer.byteLength(line) }, {
            op, id, payload: accepted.payload, metadata: accepted.metadata, publishedAt: accepted.publishedAt,
          });
        });
        reply("published", { entry }, entry.seq);
      } else if (op === "query") {
        const query = validateTelemetryQuery(request.query ?? {});
        this.record({ direction: "rx", op, ...context, bytes: Buffer.byteLength(line) }, { op, id, query });
        reply("query", { page: this.store.query(topic, query) });
      } else if (op === "subscribe") {
        const { after, epoch, where } = validateTelemetryQuery(request);
        const page = this.store.query(topic, { order: "asc", after, epoch, where });
        this.record({ direction: "rx", op, ...context, bytes: Buffer.byteLength(line) }, { op, id, after, epoch, where });
        peer.unsubscribe?.();
        peer.unsubscribe = this.store.subscribe(topic, (update: TelemetryUpdate) => {
          if (update.kind === "entry") {
            if ((after ?? 0) >= update.entry.seq || (where && !where.every(filter => matchesTelemetryFilter(update.entry, filter)))) return;
            this.send(peer, { op: "entry", entry: update.entry }, "entry", update.entry.seq);
          } else this.send(peer, { op: "clear", epoch: update.epoch, seq: update.seq, topic }, "clear", update.seq);
        });
        reply("subscribed", { epoch: page.epoch, through: page.through, ...(after === undefined ? {} : { page }) });
      } else if (op === "unsubscribe") {
        this.record({ direction: "rx", op, ...context, bytes: Buffer.byteLength(line) }, { op, id });
        peer.unsubscribe?.();
        peer.unsubscribe = undefined;
        reply("unsubscribed");
      } else throw new TelemetryError("unknown_op", "Unknown telemetry operation");
    } catch (error) {
      const failure = readError(error);
      this.record({ direction: "system", op: "ws-error", ...context, detail: failure.error.code });
      this.send(peer, { op: "error", ...(authorized ? { id } : {}), error: failure.error }, "error");
      if (!authorized) this.close(peer, 1008, "Authentication required");
    }
  }
}

