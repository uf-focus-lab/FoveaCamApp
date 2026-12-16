import type { IncomingMessage, ServerResponse } from "node:http";
import { agentContracts } from "@lib/agent/contracts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { AgentError, type AgentAdapter, type AgentConnection, type AgentEnableOptions, type AgentOperation, type AgentStatus } from "../lib/agent/types";
import { exactHttpOrigin, type UtilityBinding, utilityHostAllowed, utilityPeerIsLoopback } from "./utility-http-access";

const MAX_BODY = 128 * 1024, MAX_RESULT = 2 * 1024 * 1024, MAX_EVENTS = 8;
const json = (value: unknown): string => JSON.stringify(value ?? null, (_key, v) => typeof v === "bigint" ? { $bigint: String(v) } : v);
export const AGENT_API_VERSION = "1.0.0";
export const AGENT_API_PATH = "/agent/v1";
/** OFF by construction; callers must explicitly enable each launch. */
export class AgentHttpServer {
  private token: string | null = null;
  private lan = false;
  private origins = new Set<string>();
  private readonly streams = new Set<ServerResponse>();
  private readonly requests = new Set<ServerResponse>();
  private pending = 0;

  private readonly statusListeners = new Set<(status: AgentStatus) => void>();
  onStatus(listener: (status: AgentStatus) => void): () => void { this.statusListeners.add(listener); return () => this.statusListeners.delete(listener); }
  private changed(): void { for (const listener of this.statusListeners) { try { listener(this.status()); } catch { /* UI observer cannot break service */ } } }
  constructor(private readonly adapter: AgentAdapter, private readonly binding: () => UtilityBinding | null) {}

  status(): AgentStatus {
    const binding = this.token ? this.binding() : null;
    return {
      enabled: binding !== null, host: binding ? this.lan ? binding.host : "127.0.0.1" : null,
      port: binding?.port ?? null, lan: Boolean(binding && this.lan), connections: this.streams.size,
    };
  }

  /** Private bearer descriptor: only return to trusted local UI/0600 file. Never log it. */
  connection(): AgentConnection | null {
    const binding = this.binding();
    if (!this.token || !binding) return null;
    return { url: "http://127.0.0.1:" + binding.port + AGENT_API_PATH, token: this.token, warning: "Trusted code execution has full app and OS permissions. Deadlines cannot interrupt synchronous JS/native code or undo side effects." };
  }
  async enable(options: AgentEnableOptions = {}): Promise<AgentStatus> {
    if (this.token) throw new AgentError("already_enabled", "Agent API already enabled", 409);
    const binding = this.binding();
    if (!binding) throw new AgentError("listener_unavailable", "The utility HTTP server is unavailable", 503);
    if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) throw new AgentError("invalid_port", "Invalid port");
    if (options.lan !== undefined && typeof options.lan !== "boolean") throw new AgentError("invalid_lan", "LAN requires an explicit boolean");
    if (options.allowedOrigins !== undefined && (!Array.isArray(options.allowedOrigins) || !options.allowedOrigins.every(exactHttpOrigin))) throw new AgentError("invalid_origin", "Allowed origins must be exact HTTP or HTTPS origins");
    if (options.port && options.port !== binding.port) throw new AgentError("port_mismatch", "Choose the shared listener port in Telemetry settings", 409);
    if (options.lan && !binding.lan) throw new AgentError("lan_unavailable", "Enable LAN access on the shared listener in Telemetry settings first", 409);
    this.lan = options.lan === true;
    this.token = randomBytes(32).toString("base64url");
    this.origins = new Set(options.allowedOrigins ?? []);
    this.changed();
    return this.status();
  }
  async disable(): Promise<AgentStatus> {
    if (!this.token) return this.status();
    this.token = null; this.lan = false;
    for (const stream of this.streams) stream.end();
    this.streams.clear();
    for (const res of this.requests) if (!res.writableEnded) res.destroy();
    this.requests.clear();
    this.changed();
    // Bound cleanup to exact live ids supplied by the adapter; no retargeting.
    const instances = this.adapter.instances() as { id?: unknown }[];
    await Promise.allSettled(instances.filter(i => typeof i.id === "string").map(i => this.deadline(this.adapter.request(i.id as string, { kind: "cleanup" }), 1500)));
    return this.status();
  }
  private reply(res: ServerResponse, status: number, value: unknown): void {
    const body = json(value);
    if (Buffer.byteLength(body) > MAX_RESULT) throw new AgentError("result_too_large", "Response exceeds 2 MiB; request a smaller snapshot", 413);
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(body);
  }
  private checkAccess(req: IncomingMessage): string {
    const binding = this.binding();
    if (!this.token || !binding) throw new AgentError("disabled", "Agent API disabled", 503);
    if (!utilityHostAllowed(req, binding)) throw new AgentError("invalid_host", "Unexpected Host", 403);
    if (!this.lan && !utilityPeerIsLoopback(req)) throw new AgentError("lan_disabled", "Agent API requires a loopback connection", 403);
    const origin = req.headers.origin;
    if (origin !== undefined && !this.origins.has(origin)) throw new AgentError("invalid_origin", "Browser origin is not allowed", 403);
    return this.token;
  }
  private authenticate(req: IncomingMessage): void {
    const token = this.checkAccess(req);
    const supplied = req.headers.authorization;
    const actual = Buffer.from(supplied?.startsWith("Bearer ") ? supplied.slice(7) : "");
    const expected = Buffer.from(token);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new AgentError("unauthorized", "Bearer authentication required", 401);
  }
  private async body(req: IncomingMessage): Promise<any> {
    if (!req.headers["content-type"]?.startsWith("application/json")) throw new AgentError("invalid_content_type", "Expected application/json", 415);
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of req) { bytes += chunk.length; if (bytes > MAX_BODY) throw new AgentError("body_too_large", "Request body exceeds 128 KiB", 413); chunks.push(Buffer.from(chunk)); }
    this.authenticate(req);
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new AgentError("invalid_json", "Invalid JSON"); }
  }
  private async deadline<T>(promise: Promise<T>, milliseconds = 10_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AgentError("deadline_exceeded", "Stopped waiting; work may still be running and side effects may already have occurred", 504)), milliseconds); })]); }
    finally { if (timer) clearTimeout(timer); }
  }
  private live(id: string): void {
    if (!(this.adapter.instances() as { id?: string; phase?: string }[]).some(instance => instance.id === id && (!instance.phase || instance.phase === "live"))) throw new AgentError("stale_instance", "Instance is missing or no longer live; select a new id explicitly", 410);
  }
  private async request(id: string, operation: AgentOperation): Promise<unknown> {
    this.live(id); return this.deadline(this.adapter.request(id, operation));
  }
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      if (req.method === "OPTIONS" && req.headers.origin) {
        this.checkAccess(req);
        res.writeHead(204, {
          "Access-Control-Allow-Origin": req.headers.origin, "Vary": "Origin",
          "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
        });
        res.end();
        return;
      }
      this.authenticate(req);
      if (req.headers.origin) { res.setHeader("Access-Control-Allow-Origin", req.headers.origin); res.setHeader("Vary", "Origin"); }
      this.requests.add(res);
      res.once("close", () => this.requests.delete(res));
      if (this.pending >= 16) throw new AgentError("busy", "Too many pending requests", 429);
      this.pending++;
      try {
        // Credentials in URLs are never supported, including on SSE.
        if (url.searchParams.has("token") || url.searchParams.has("access_token")) throw new AgentError("url_token_forbidden", "Use Authorization header");
        if (url.pathname !== AGENT_API_PATH && !url.pathname.startsWith(AGENT_API_PATH + "/")) {
          throw new AgentError("not_found", "Expected " + AGENT_API_PATH, 404);
        }
        const parts = url.pathname.slice("/agent".length).split("/").filter(Boolean).map(decodeURIComponent);
        const method = req.method ?? "GET";
        if (method === "GET" && parts.length === 1) return this.reply(res, 200, { version: AGENT_API_VERSION, apps: "/agent/v1/apps", contracts: "/agent/v1/contracts", instances: "/agent/v1/instances", openapi: "/agent/v1/openapi.json", executionContexts: ["main", "orchestrator"], authentication: "Authorization: Bearer <private token>", activation: "Discovery, snapshots, events and contracts are passive; launching apps and commands may acquire hardware", limits: { bodyBytes: MAX_BODY, resultBytes: MAX_RESULT, pending: 16, sse: MAX_EVENTS, deadlineMs: 10000 } });
        if (method === "GET" && parts[1] === "openapi.json") return this.reply(res, 200, agentOpenApi);
        if (method === "GET" && parts[1] === "contracts" && parts.length === 2) return this.reply(res, 200, agentContracts());
        if (method === "GET" && parts[1] === "apps" && parts.length === 2) return this.reply(res, 200, this.adapter.apps());
        if (method === "GET" && parts[1] === "instances" && parts.length === 2) return this.reply(res, 200, this.adapter.instances());
        if (method === "POST" && parts[1] === "apps" && parts[3] === "launch" && parts.length === 4) {
          if (!this.adapter.launch) throw new AgentError("unsupported", "App launch unavailable", 501);
          return this.reply(res, 200, await this.deadline(this.adapter.launch(parts[2])));
        }
        if (method === "POST" && parts[1] === "execute" && parts[2] === "main" && parts.length === 3) {
          if (!this.adapter.execute) throw new AgentError("unsupported", "Main execution unavailable", 501);
          const { code } = await this.body(req);
          if (typeof code !== "string" || code.length > 65536) throw new AgentError("invalid_code", "Expected code of at most 64 KiB");
          return this.reply(res, 200, await this.deadline(this.adapter.execute(code)));
        }
        if (parts[1] === "instances" && parts[2]) {
          const id = parts[2]; this.live(id);
          if (method === "GET" && parts[3] === "events" && parts.length === 4) return this.stream(id, req, res);
          if (method === "POST" && parts[3] === "request" && parts.length === 4) return this.reply(res, 200, await this.request(id, await this.body(req)));
          if (method === "GET" && parts[3] === "sessions" && parts.length === 4) return this.reply(res, 200, await this.request(id, { kind: "sessions" }));
          if (method === "GET" && parts[3] === "sessions" && parts[4] && parts.length === 5) return this.reply(res, 200, await this.request(id, { kind: "snapshot", session: parts[4] }));
          if (method === "PATCH" && parts[3] === "sessions" && parts[4] && parts[5] === "state" && parts.length === 6) {
            const { patch, revision } = await this.body(req);
            return this.reply(res, 200, await this.request(id, { kind: "patch-state", session: parts[4], patch, revision }));
          }
          if (method === "POST" && parts[3] === "sessions" && parts[4] && parts[5] === "commands" && parts[6] && parts.length === 7) {
            const { argument } = await this.body(req);
            return this.reply(res, 200, await this.request(id, { kind: "command", session: parts[4], command: parts[6], argument }));
          }
        }
        throw new AgentError("not_found", "Unknown endpoint", 404);
      } finally { this.pending--; }
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.end(); return; }
      const e = error as { code?: string; message?: string; status?: number };
      try { this.reply(res, e.status ?? 422, { error: { code: e.code ?? "operation_failed", message: e.message ?? String(error) } }); } catch { res.writeHead(500); res.end(); }
    }
  }
  private stream(id: string, req: IncomingMessage, res: ServerResponse): void {
    if (this.streams.size >= MAX_EVENTS) throw new AgentError("stream_limit", "Too many event streams", 429);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    this.streams.add(res); this.changed();
    let sequence = 0, disposed = false, running = false;
    let lastHeartbeat = Date.now();
    let dispose: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      if (timer) clearInterval(timer);
      dispose?.(); this.streams.delete(res); this.changed();
    };
    const close = () => { if (disposed) return; cleanup(); if (!res.destroyed && !res.writableEnded) res.end(); };
    const send = (event: unknown): boolean => {
      if (disposed || res.destroyed || res.writableEnded) { cleanup(); return false; }
      try {
        const body = json(event);
        if (Buffer.byteLength(body) > 128 * 1024 || !res.write(`data: ${body}\n\n`)) { close(); return false; }
        return true;
      } catch { close(); return false; }
    };
    req.on("aborted", cleanup); res.on("close", cleanup); res.on("error", close);
    if (!send({ kind: "connected", instanceId: id })) return;
    dispose = this.adapter.subscribe?.(id, event => { send(event); });
    // A synchronous subscription callback can close before its disposer is returned.
    if (disposed) { dispose?.(); return; }
    timer = setInterval(() => {
      if (disposed) return;
      try { this.live(id); } catch { send({ kind: "instance-exit", instanceId: id }); close(); return; }
      if (Date.now() - lastHeartbeat >= 5000) {
        lastHeartbeat = Date.now();
        try { if (!res.write(": heartbeat\n\n")) { close(); return; } } catch { close(); return; }
      }
      if (dispose || running) return;
      running = true;
      void this.request(id, { kind: "events", after: sequence }).then(value => {
        if (disposed) return;
        const batch = value as { sequence: number; events: unknown[]; gap: boolean };
        sequence = batch.sequence;
        if (batch.gap && !send({ kind: "gap", sequence })) return;
        for (const event of batch.events ?? []) if (!send(event)) break;
      }).catch(error => { if (!disposed) { send({ kind: "error", message: String(error) }); close(); } }).finally(() => { running = false; });
    }, 500);

  }
}
const operationSchema = { type: "object", required: ["kind"], properties: { kind: { type: "string", enum: ["sessions", "snapshot", "patch-state", "command", "execute", "patch-command", "remove-patch", "patch-hook", "remove-hook", "patches", "events", "cleanup"] }, session: { type: "string" }, command: { type: "string" }, code: { type: "string", maxLength: 65536 }, name: { type: "string" }, revision: { type: "integer", minimum: 0 }, argument: {}, patch: { type: "object" }, after: { type: "integer", minimum: 0 } } };
const response = { "200": { description: "Successful result; commands return their actual handler result" }, "400": { description: "Validation error" }, "401": { description: "Bearer token required" }, "403": { description: "Unexpected Host or Origin" }, "410": { description: "Stale immutable instance id" }, "422": { description: "Handler failed; side effects may have occurred" }, "504": { description: "Stopped waiting; work may still run" } };
export const agentOpenApi = {
  openapi: "3.1.0", info: { title: "FoveaCam trusted local Agent API", version: AGENT_API_VERSION },
  security: [{ bearerAuth: [] }], components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } }, schemas: { Operation: operationSchema } },
  paths: Object.fromEntries([
    ["/agent/v1", "get", "Discovery"], ["/agent/v1/openapi.json", "get", "OpenAPI document"],
    ["/agent/v1/contracts", "get", "Session schemas keyed by name"],
    ["/agent/v1/apps", "get", "App catalog (passive)"], ["/agent/v1/instances", "get", "Live immutable instance ids"],
    ["/agent/v1/apps/{appId}/launch", "post", "Explicitly launch app through WindowManager"],
    ["/agent/v1/instances/{instanceId}/sessions", "get", "Passive session snapshots"],
    ["/agent/v1/instances/{instanceId}/sessions/{session}", "get", "Passive authoritative snapshot"],
    ["/agent/v1/instances/{instanceId}/sessions/{session}/state", "patch", "Validated state patch with revision acknowledgement"],
    ["/agent/v1/instances/{instanceId}/sessions/{session}/commands/{command}", "post", "Invoke command with argument"],
    ["/agent/v1/instances/{instanceId}/events", "get", "Passive bounded SSE stream; Authorization header required"],
    ["/agent/v1/instances/{instanceId}/request", "post", "Orchestrator operations including trusted JS, named command and event-hook patches"],
    ["/agent/v1/execute/main", "post", "Execute trusted JavaScript with full main-process authority"],
  ].map(([route, method, summary]) => [route, { [method]: { summary, parameters: [...route.matchAll(/\{(\w+)\}/g)].map(match => ({ name: match[1], in: "path", required: true, schema: { type: "string" } })), ...(method !== "get" ? { requestBody: { content: { "application/json": { schema: route.endsWith("/request") ? { $ref: "#/components/schemas/Operation" } : { type: "object" } } } } } : {}), responses: response } }])),
};
