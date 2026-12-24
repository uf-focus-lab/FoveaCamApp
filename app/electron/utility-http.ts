import http from "node:http";
import type { Socket } from "node:net";
import type { AgentAdapter } from "../lib/agent/types";
import {
  DEFAULT_TELEMETRY_CONFIG, type TelemetryConnection, type TelemetryServerConfig, type TelemetrySnapshot, type TelemetryStatus,
} from "../lib/telemetry/types";
import { TELEMETRY_TRUSTED_MARKER } from "../lib/telemetry/pairing-protocol";
import { validateTelemetryConfig } from "../lib/telemetry/validation";
import { CONNECTOR_PATH } from "../lib/connector/types";
import { AgentHttpServer } from "./agent-http";
import { ConnectorHub } from "./connector-hub";
import { TELEMETRY_PATH, TelemetryHttp, telemetryReply } from "./telemetry-http";
import { TelemetryPairing } from "./telemetry-pairing";
import { TelemetryStore } from "./telemetry-store";
import { type UtilityBinding, utilityAddresses, utilityHostAllowed, utilityPeerIsLoopback } from "./utility-http-access";

interface Listener {
  binding: UtilityBinding;
  server: http.Server;
  sockets: Set<Socket>;
}

const MAX_REQUEST_HEADERS = 32;
const isRoute = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + "/");

function parseTarget(req: http.IncomingMessage): { path: string; url: URL | null } {
  const target = req.url ?? "";
  const path = target.split("?", 1)[0];
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\") || target.includes("#")) return { path, url: null };
  try { return { path, url: new URL(target, "http://localhost") }; }
  catch { return { path, url: null }; }
}

function rejection(socket: NodeJS.WritableStream, code: number, reason: string): void {
  socket.end("HTTP/1.1 " + code + " " + reason + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

/** One main-process listener for `/connect`, `/agent` and `/telemetry`. Trusted-execution
 *  activation, telemetry history and the connector hub have separate lifetimes. */
export class UtilityHttpServer {
  readonly store = new TelemetryStore(update => {
    if (update.kind === "entry" && update.entry.source.transport === "app") {
      const { topic, seq, source } = update.entry;
      this.telemetry.record({ direction: "rx", op: "publish", topic, entrySeq: seq, transport: "app", detail: source.instanceId }, update.entry);
    }
  });
  readonly connector = new ConnectorHub();
  readonly agent: AgentHttpServer;
  private readonly pairing: TelemetryPairing;
  private readonly telemetry: TelemetryHttp;
  private config = validateTelemetryConfig(DEFAULT_TELEMETRY_CONFIG);
  private current: Listener | null = null;
  private error: string | null = null;
  private transition: Promise<unknown> = Promise.resolve();
  private readonly statusListeners = new Set<(status: TelemetryStatus) => void>();

  constructor(adapter: AgentAdapter, telemetryPairingFile?: string) {
    this.pairing = new TelemetryPairing(telemetryPairingFile);
    this.telemetry = new TelemetryHttp(this.store, this.pairing, () => this.config.trustLan);
    this.agent = new AgentHttpServer(adapter, () => this.binding, this.connector);
  }

  get binding(): UtilityBinding | null { return this.current?.binding ?? null; }

  status(): TelemetryStatus {
    const binding = this.current?.binding;
    return {
      state: binding ? "listening" : this.error ? "error" : "stopped",
      config: { ...this.config },
      host: binding?.host ?? null,
      port: binding?.port ?? null,
      addresses: binding ? utilityAddresses(binding.lan) : [],
      error: this.error,
    };
  }

  connection(): TelemetryConnection | null {
    const binding = this.current?.binding;
    if (!binding) return null;
    const endpoint = "127.0.0.1:" + binding.port + TELEMETRY_PATH + "/";
    const { trustLan } = this.config;
    return {
      httpUrl: "http://" + endpoint, wsUrl: "ws://" + endpoint, trustLan, serverId: this.pairing.serverId,
      ...(trustLan ? { token: TELEMETRY_TRUSTED_MARKER } : {}),
    };
  }

  snapshot(): TelemetrySnapshot {
    return {
      status: this.status(), epoch: this.store.epoch, topics: this.store.topics(),
      peers: this.telemetry.peers(), events: this.telemetry.log(), pairing: this.pairing.snapshot(),
    };
  }

  eventDetail(seq: number) { return this.telemetry.eventDetail(seq); }

  approvePairing(id: string): void {
    const client = this.pairing.approve(id);
    this.telemetry.record({ direction: "system", op: "pairing-approved", clientId: client.id, clientName: client.name });
  }

  denyPairing(id: string): void {
    const request = this.pairing.deny(id);
    this.telemetry.record({ direction: "system", op: "pairing-denied", clientId: request.clientId, clientName: request.name });
  }

  revokeClient(id: string): void {
    const client = this.pairing.revoke(id);
    this.telemetry.revokeClient(client.id);
    this.telemetry.record({ direction: "system", op: "pairing-revoked", clientId: client.id, clientName: client.name });
  }

  onStatus(listener: (status: TelemetryStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private changed(): void {
    const status = this.status();
    for (const listener of this.statusListeners) {
      try { listener(status); } catch { /* A UI observer cannot interrupt the listener. */ }
    }
  }

  start(config: TelemetryServerConfig = DEFAULT_TELEMETRY_CONFIG): Promise<TelemetryStatus> {
    return this.configure(config);
  }

  configure(config: TelemetryServerConfig): Promise<TelemetryStatus> {
    return this.serialize(() => this.apply(validateTelemetryConfig(config)));
  }

  stop(): Promise<void> {
    return this.serialize(async () => {
      try { await this.agent.disable(); }
      finally {
        if (this.current) await this.close(this.current);
        this.current = null;
        this.error = null;
        this.pairing.resetSessions();
        this.changed();
      }
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation, operation);
    this.transition = result.catch(() => {});
    return result;
  }

  private async apply(config: TelemetryServerConfig): Promise<TelemetryStatus> {
    const old = this.current;
    const previousTrust = this.config.trustLan;
    if (old && config.lan === this.config.lan && (
      config.port === this.config.port || config.port === old.binding.port
    )) {
      this.config = config;
      this.error = null;
      this.telemetry.updateTrust(previousTrust);
      this.changed();
      return this.status();
    }

    // Fixed ports cannot bind to both IPv4 scopes simultaneously. If we have
    // to release one first, reclaim its actual port in case the new bind fails.
    const mustRelease = old && config.port === old.binding.port;
    if (mustRelease) await this.close(old);
    let next: Listener;
    try {
      next = await this.listen(config.lan, config.port);
    } catch (error) {
      this.error = error instanceof Error ? error.message : "Utility listener failed to start";
      if (!old) this.config = config;
      if (mustRelease) {
        try { this.current = await this.listen(old.binding.lan, old.binding.port); }
        catch {
          this.current = null;
          await this.agent.disable();
          this.error += ". The previous listener could not be restored.";
        }
      }
      this.telemetry.record({ direction: "system", op: "listen-error", detail: this.error });
      this.changed();
      throw new Error(this.error);
    }

    // Rebinding changes the exposed endpoint, so require fresh Agent opt-in.
    // Revoke before publishing the new binding. Telemetry retains its client
    // approvals and history. Old sockets are disconnected to apply the new scope.
    try { await this.agent.disable(); }
    finally {
      this.current = next;
      this.config = config;
      this.telemetry.updateTrust(previousTrust);
      this.error = null;
      if (old && !mustRelease) await this.close(old);
      this.telemetry.record({ direction: "system", op: "listen", detail: next.binding.host + ":" + next.binding.port });
      this.changed();
    }
    return this.status();
  }

  private async listen(lan: boolean, port: number): Promise<Listener> {
    const host = lan ? "0.0.0.0" : "127.0.0.1";
    const server = http.createServer({ maxHeaderSize: 16 * 1024 });
    const listener: Listener = { binding: { host, port, lan }, server, sockets: new Set() };
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5000;
    // Node truncates parsed header pairs at this limit, which can hide Origin.
    // The byte limit bounds parsing. Reject excessive pairs on both paths.
    server.maxHeadersCount = 0;
    server.maxConnections = 64;
    server.on("connection", socket => {
      listener.sockets.add(socket);
      socket.once("close", () => listener.sockets.delete(socket));
    });
    server.setTimeout(15_000, socket => socket.destroy());
    server.on("request", (req, res) => {
      const target = parseTarget(req);
      const isTelemetry = isRoute(target.path, TELEMETRY_PATH);
      if (isTelemetry) res.setHeader("Access-Control-Allow-Origin", "*");
      if (req.rawHeaders.length > 2 * MAX_REQUEST_HEADERS) {
        res.setHeader("Connection", "close");
        telemetryReply(res, 431, { error: { code: "too_many_headers", message: "Too many request headers" } });
        return;
      }
      if (this.current !== listener) { telemetryReply(res, 503, { error: { code: "listener_changing" } }); return; }
      if (isTelemetry && !this.allowed(req, listener.binding)) { telemetryReply(res, 403, { error: { code: "invalid_host", message: "Unexpected Host or peer" } }); return; }
      if (!target.url) { telemetryReply(res, 400, { error: { code: "invalid_path", message: "Expected an origin-relative path" } }); return; }
      if (isTelemetry) void this.telemetry.handle(req, res, target.url);
      else if (isRoute(target.path, "/agent")) void this.agent.handle(req, res, target.url);
      else telemetryReply(res, 404, { error: { code: "not_found", message: "Unknown utility endpoint" } });
    });
    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      if (req.rawHeaders.length > 2 * MAX_REQUEST_HEADERS) { rejection(socket, 431, "Too many request headers"); return; }
      if (this.current !== listener) { rejection(socket, 503, "Listener changing"); return; }
      const target = parseTarget(req);
      if (target.path === CONNECTOR_PATH) {
        (socket as Socket).setTimeout(0);
        this.connector.upgrade(req, socket, head);
        return;
      }
      if (!this.allowed(req, listener.binding)) { rejection(socket, 403, "Unexpected Host or peer"); return; }
      if (!target.url || !isRoute(target.path, TELEMETRY_PATH)) { rejection(socket, 404, "Unknown WebSocket endpoint"); return; }
      // Upgraded sockets use WebSocket auth and heartbeat timers.
      (socket as Socket).setTimeout(0);
      this.telemetry.upgrade(req, socket, head, target.url);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    listener.binding.port = (server.address() as { port: number }).port;
    server.on("error", error => {
      if (this.current !== listener) return;
      this.error = error.message;
      this.telemetry.record({ direction: "system", op: "listener-error", detail: this.error });
      this.changed();
    });
    return listener;
  }

  private allowed(req: http.IncomingMessage, binding: UtilityBinding): boolean {
    return utilityHostAllowed(req, binding) && (binding.lan || utilityPeerIsLoopback(req));
  }

  private async close(listener: Listener): Promise<void> {
    await new Promise<void>(resolve => {
      listener.server.close(() => resolve());
      for (const socket of listener.sockets) socket.destroy();
    });
  }
}
