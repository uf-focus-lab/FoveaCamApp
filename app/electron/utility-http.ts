import http from "node:http";
import type { Socket } from "node:net";
import type { AgentAdapter } from "../lib/agent/types";
import { CONNECTOR_PATH } from "../lib/connector/types";
import { TARGET_PATH } from "../lib/target-display";
import { AgentHttpServer } from "./agent-http";
import { ConnectorHub } from "./connector-hub";
import type { UtilityBinding } from "./utility-http-access";

export interface ListenerConfig {
  /** 0 picks a free port. */
  port: number;
  lan: boolean;
}

interface Listener {
  config: ListenerConfig;
  binding: UtilityBinding;
  server: http.Server;
  sockets: Set<Socket>;
}

const MAX_REQUEST_HEADERS = 32;

function parseTarget(req: http.IncomingMessage): { path: string; url: URL | null } {
  const target = req.url ?? "";
  const path = target.split("?", 1)[0];
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\") || target.includes("#")) return { path, url: null };
  try { return { path, url: new URL(target, "http://localhost") }; }
  catch { return { path, url: null }; }
}

function refuse(res: http.ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: { code, message } }));
}

function refuseUpgrade(socket: NodeJS.WritableStream, status: number, reason: string): void {
  socket.end("HTTP/1.1 " + status + " " + reason + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

/** One main-process listener for `/connect`, `/target` and `/agent`. The connector hub outlives
 *  every listener; trusted execution ends with the listener it was enabled on. */
export class UtilityHttpServer {
  readonly connector = new ConnectorHub();
  readonly agent: AgentHttpServer;
  private current: Listener | null = null;
  private transition: Promise<unknown> = Promise.resolve();

  /** `targetPage`: the calibration target's HTML, read for each request. */
  constructor(adapter: AgentAdapter, private readonly targetPage?: () => Promise<string>) {
    this.agent = new AgentHttpServer(adapter, () => this.binding, this.connector);
  }

  get binding(): UtilityBinding | null { return this.current?.binding ?? null; }

  /** Rejects when the address cannot be opened; the previous listener then stays. */
  listen(config: ListenerConfig): Promise<void> {
    return this.serialize(() => this.move(config));
  }

  stop(): Promise<void> {
    return this.serialize(async () => {
      try { await this.agent.disable(); }
      finally {
        const old = this.current;
        this.current = null;
        if (old) await this.close(old);
      }
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation, operation);
    this.transition = result.catch(() => {});
    return result;
  }

  private async move({ port, lan }: ListenerConfig): Promise<void> {
    const old = this.current;
    if (old && lan === old.config.lan && [old.config.port, old.binding.port].includes(port)) return;

    // One port cannot be open for both scopes at once: release it first, and take it
    // back if the new scope cannot be opened.
    const mustRelease = old && port === old.binding.port;
    if (mustRelease) await this.close(old);
    let next: Listener;
    try {
      next = await this.open(lan, port);
    } catch (error) {
      if (mustRelease) {
        try { this.current = await this.open(old.binding.lan, old.binding.port); }
        catch {
          this.current = null;
          await this.agent.disable();
          throw new Error(`${(error as Error).message}. The previous listener could not be restored.`);
        }
      }
      throw error;
    }
    try { await this.agent.disable(); }
    finally {
      this.current = next;
      if (old && !mustRelease) await this.close(old);
    }
  }

  private async open(lan: boolean, port: number): Promise<Listener> {
    const host = lan ? "0.0.0.0" : "127.0.0.1";
    const server = http.createServer({ maxHeaderSize: 16 * 1024 });
    const listener: Listener = { config: { port, lan }, binding: { host, port, lan }, server, sockets: new Set() };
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
      if (req.rawHeaders.length > 2 * MAX_REQUEST_HEADERS) {
        res.setHeader("Connection", "close");
        return refuse(res, 431, "too_many_headers", "Too many request headers");
      }
      if (this.current !== listener) return refuse(res, 503, "listener_changing", "The listener is changing");
      const { path, url } = parseTarget(req);
      if (!url) return refuse(res, 400, "invalid_path", "Expected an origin-relative path");
      if (path === TARGET_PATH && this.targetPage && req.method === "GET") return void this.serveTarget(res, this.targetPage);
      if (path !== "/agent" && !path.startsWith("/agent/")) return refuse(res, 404, "not_found", "Unknown endpoint");
      void this.agent.handle(req, res, url);
    });
    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      if (req.rawHeaders.length > 2 * MAX_REQUEST_HEADERS) return refuseUpgrade(socket, 431, "Too many request headers");
      if (this.current !== listener) return refuseUpgrade(socket, 503, "Listener changing");
      if (parseTarget(req).path !== CONNECTOR_PATH) return refuseUpgrade(socket, 404, "Unknown WebSocket endpoint");
      // The hub's own ping decides when a WebSocket is dead.
      (socket as Socket).setTimeout(0);
      this.connector.upgrade(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    listener.binding.port = (server.address() as { port: number }).port;
    server.on("error", error => console.error("[connector] listener:", error));
    return listener;
  }

  private async serveTarget(res: http.ServerResponse, page: () => Promise<string>): Promise<void> {
    try {
      const html = await page();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
    } catch (error) {
      refuse(res, 500, "no_page", (error as Error).message);
    }
  }

  private async close(listener: Listener): Promise<void> {
    await new Promise<void>(resolve => {
      listener.server.close(() => resolve());
      for (const socket of listener.sockets) socket.destroy();
    });
  }
}
