import type { IncomingMessage, ServerResponse } from "node:http";
import { agentContracts } from "@lib/agent/contracts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { AgentError, type AgentAdapter, type AgentConnection, type AgentEnableOptions, type AgentOperation, type AgentStatus } from "../lib/agent/types";
import { connectorJson as json } from "../lib/connector/log";
import { AGENT_NAME, ConnectorError, connectorError, type ConnectorFault, type PendingCall } from "../lib/connector/types";
import type { ConnectorHub } from "./connector-hub";
import { exactHttpOrigin, type UtilityBinding, utilityHostAllowed, utilityPeerIsLoopback } from "./utility-http-access";

const HELD_CALL_PROBE_MS = 10_000;
const MAX_BODY = 128 * 1024, MAX_RESULT = 2 * 1024 * 1024, MAX_EVENTS = 8;
/** HTTP status per connector fault; a handler's own code is 422. */
const FAULT_STATUS: Record<string, number> = {
  unknown_command: 404, unavailable: 409, invalid_args: 400, busy: 429, no_ack: 504, timeout: 504, cancelled: 409, peer_gone: 410, app_closed: 410,
};
/** `/request` operations that only read. Everything else is logged. */
const READ_OPERATIONS = ["sessions", "snapshot", "patches", "events"];
/** How many ended `?wait=ack` calls keep their answer. */
const ENDED_OPERATIONS = 32;
type OperationAnswer = { status: "running" } | { status: "done"; value: unknown } | { status: "done"; too_large: { bytes: number } } | { status: "error"; error: ConnectorFault };
interface StartedOperation { answer: OperationAnswer; needsToken: boolean; ended: Promise<void>; cancel(): void }
/** An answer larger than a response can be is kept as its size. */
function doneAnswer(value: unknown): OperationAnswer {
  const answer = { status: "done" as const, value };
  const bytes = Buffer.byteLength(json(answer));
  return bytes > MAX_RESULT ? { status: "done", too_large: { bytes } } : answer;
}
export const AGENT_API_VERSION = "3.0.0";
export const AGENT_API_PATH = "/agent/v1";
/** Discovery, state and listed commands are open to whoever reaches the listener. Trusted
 *  execution (`execute/main`, `request`) and unlisted commands need the per-launch bearer token.
 *  spec: docs/spec/orchestration/agent-api.md */
export class AgentHttpServer {
  private token: string | null = null;
  private lan = false;
  private origins = new Set<string>();
  private readonly streams = new Set<ServerResponse>();
  private readonly requests = new Set<ServerResponse>();
  private pending = 0;
  /** Calls answered at acknowledgement, by an id only their caller knows. */
  private readonly operations = new Map<string, StartedOperation>();

  private readonly statusListeners = new Set<(status: AgentStatus) => void>();
  onStatus(listener: (status: AgentStatus) => void): () => void { this.statusListeners.add(listener); return () => this.statusListeners.delete(listener); }
  private changed(): void { for (const listener of this.statusListeners) { try { listener(this.status()); } catch { /* UI observer cannot break service */ } } }
  constructor(private readonly adapter: AgentAdapter, private readonly binding: () => UtilityBinding | null, private readonly connector: ConnectorHub) {}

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
    if (!binding) throw new AgentError("listener_unavailable", "Turn the connector on first", 503);
    if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) throw new AgentError("invalid_port", "Invalid port");
    if (options.lan !== undefined && typeof options.lan !== "boolean") throw new AgentError("invalid_lan", "LAN requires an explicit boolean");
    if (options.allowedOrigins !== undefined && (!Array.isArray(options.allowedOrigins) || !options.allowedOrigins.every(exactHttpOrigin))) throw new AgentError("invalid_origin", "Allowed origins must be exact HTTP or HTTPS origins");
    if (options.port && options.port !== binding.port) throw new AgentError("port_mismatch", "Choose the port in the connector settings", 409);
    if (options.lan && !binding.lan) throw new AgentError("lan_unavailable", "Choose LAN in the connector settings first", 409);
    this.lan = options.lan === true;
    this.token = randomBytes(32).toString("base64url");
    this.origins = new Set(options.allowedOrigins ?? []);
    this.changed();
    return this.status();
  }
  async disable(): Promise<AgentStatus> {
    if (!this.token) return this.status();
    this.token = null; this.lan = false;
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
    if (!this.token || !binding) throw new AgentError("disabled", "Trusted execution is off", 503);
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
  private holdsToken(req: IncomingMessage): boolean {
    try { this.authenticate(req); return true; } catch { return false; }
  }
  private async body(req: IncomingMessage, trusted = false): Promise<any> {
    if (!req.headers["content-type"]?.startsWith("application/json")) throw new AgentError("invalid_content_type", "Expected application/json", 415);
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of req) { bytes += chunk.length; if (bytes > MAX_BODY) throw new AgentError("body_too_large", "Request body exceeds 128 KiB", 413); chunks.push(Buffer.from(chunk)); }
    if (trusted) this.authenticate(req);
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
  private waitsForAck(url: URL): boolean {
    const wait = url.searchParams.get("wait");
    if (wait !== null && wait !== "ack") throw new AgentError("invalid_wait", "wait can only be ack");
    return wait === "ack";
  }
  /** Until its answer is sent, a dropped connection cancels the call. */
  private async invoke(req: IncomingMessage, res: ServerResponse, url: URL, command: string): Promise<void> {
    const waitsForAck = this.waitsForAck(url);
    const needsToken = this.holdsToken(req);
    const body: { argument?: unknown; ackMs?: number; doneMs?: number } | null = await this.body(req);
    req.socket.setTimeout(0);
    const { dispatcher } = this.connector, holds = dispatcher.opens(command);
    if (holds && waitsForAck) throw new AgentError("invalid_wait", `${command} lasts as long as its request; it cannot outlive it with wait=ack`);
    const call = dispatcher.request(AGENT_NAME, command, body?.argument, { as: "agent", ackMs: body?.ackMs, doneMs: body?.doneMs });
    res.once("close", call.cancel);
    if (res.destroyed) call.cancel();
    if (holds) {
      req.socket.setKeepAlive(true, HELD_CALL_PROBE_MS); // a client that vanished ends it too
      this.pending--;
      try { return this.reply(res, 200, await call.done); }
      finally { this.pending++; }
    }
    if (!waitsForAck) return this.reply(res, 200, await call.done);
    await call.acked;
    res.off("close", call.cancel);
    this.reply(res, 202, { operation: this.keep(call, needsToken) });
  }
  private keep({ done, cancel }: PendingCall, needsToken: boolean): string {
    const id = randomBytes(16).toString("base64url");
    const end = (answer: OperationAnswer) => {
      operation.answer = answer;
      this.operations.delete(id);
      this.operations.set(id, operation);
      const ended = [...this.operations].filter(([, { answer }]) => answer.status !== "running");
      for (const [oldest] of ended.slice(0, -ENDED_OPERATIONS)) this.operations.delete(oldest);
    };
    const operation: StartedOperation = {
      cancel, needsToken, answer: { status: "running" },
      ended: done.then(value => end(doneAnswer(value))).catch((error) => {
        const { code, message } = connectorError(error);
        end({ status: "error", error: { code, message } });
      }),
    };
    this.operations.set(id, operation);
    return id;
  }
  private async operation(req: IncomingMessage, id: string, cancel: boolean): Promise<OperationAnswer> {
    const operation = this.operations.get(id);
    if (!operation) throw new AgentError("unknown_operation", `No operation ${id}; it was never started with wait=ack, or ended too long ago`, 404);
    if (operation.needsToken) this.authenticate(req);
    if (cancel) { operation.cancel(); await operation.ended; }
    return operation.answer;
  }
  private track<T>(operation: string, args: unknown, run: () => Promise<T>): Promise<T> {
    return this.connector.log.track(AGENT_NAME, `agent:${operation}`, args, run);
  }
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const parts = url.pathname.slice("/agent".length).split("/").filter(Boolean).map(decodeURIComponent);
      const trusted = parts[1] === "execute" || parts[1] === "instances" && parts[3] === "request";
      if (trusted && req.method === "OPTIONS") this.checkAccess(req);
      else if (trusted) this.authenticate(req);
      if (!trusted) res.setHeader("Access-Control-Allow-Origin", "*");
      else if (req.headers.origin) { res.setHeader("Access-Control-Allow-Origin", req.headers.origin); res.setHeader("Vary", "Origin"); }
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          ...(!trusted && req.headers["access-control-request-private-network"] === "true" ? { "Access-Control-Allow-Private-Network": "true" } : {}),
        });
        res.end();
        return;
      }
      this.connector.noteHttp();
      if (trusted) {
        this.requests.add(res);
        res.once("close", () => this.requests.delete(res));
      }
      if (this.pending >= 16) throw new AgentError("busy", "Too many pending requests", 429);
      this.pending++;
      try {
        // Credentials in URLs are never supported, including on SSE.
        if (url.searchParams.has("token") || url.searchParams.has("access_token")) throw new AgentError("url_token_forbidden", "Use Authorization header");
        if (url.pathname !== AGENT_API_PATH && !url.pathname.startsWith(AGENT_API_PATH + "/")) {
          throw new AgentError("not_found", "Expected " + AGENT_API_PATH, 404);
        }
        const method = req.method ?? "GET";
        if (method === "GET" && parts.length === 1) return this.reply(res, 200, { version: AGENT_API_VERSION, apps: "/agent/v1/apps", contracts: "/agent/v1/contracts", instances: "/agent/v1/instances", commands: "/agent/v1/commands", openapi: "/agent/v1/openapi.json", executionContexts: ["main", "orchestrator"], authentication: "None, except /execute/main, /instances/{id}/request and commands no list offers: Authorization: Bearer <private token>", activation: "Discovery, snapshots, events and contracts are passive; launching apps and commands may acquire hardware", limits: { bodyBytes: MAX_BODY, resultBytes: MAX_RESULT, pending: 16, sse: MAX_EVENTS, deadlineMs: 10000 } });
        if (method === "GET" && parts[1] === "openapi.json") return this.reply(res, 200, agentOpenApi);
        if (method === "GET" && parts[1] === "contracts" && parts.length === 2) return this.reply(res, 200, agentContracts());
        if (method === "GET" && parts[1] === "apps" && parts.length === 2) return this.reply(res, 200, this.adapter.apps());
        if (method === "GET" && parts[1] === "commands" && parts.length === 2) return this.reply(res, 200, this.connector.dispatcher.lists());
        if (method === "POST" && parts[1] === "commands" && parts[2] && parts.length === 3) return await this.invoke(req, res, url, parts[2]);
        if ((method === "GET" || method === "DELETE") && parts[1] === "operations" && parts[2] && parts.length === 3) return this.reply(res, 200, await this.operation(req, parts[2], method === "DELETE"));
        if (method === "GET" && parts[1] === "instances" && parts.length === 2) return this.reply(res, 200, this.adapter.instances());
        if (method === "POST" && parts[1] === "apps" && parts[3] === "launch" && parts.length === 4) {
          const { launch } = this.adapter;
          if (!launch) throw new AgentError("unsupported", "App launch unavailable", 501);
          return this.reply(res, 200, await this.track("launch", { app: parts[2] }, () => this.deadline(launch(parts[2]))));
        }
        if (method === "POST" && parts[1] === "execute" && parts[2] === "main" && parts.length === 3) {
          const { execute } = this.adapter;
          if (!execute) throw new AgentError("unsupported", "Main execution unavailable", 501);
          const { code } = await this.body(req, true);
          if (typeof code !== "string" || code.length > 65536) throw new AgentError("invalid_code", "Expected code of at most 64 KiB");
          return this.reply(res, 200, await this.track("execute-main", { code }, () => this.deadline(execute(code))));
        }
        if (parts[1] === "instances" && parts[2]) {
          const id = parts[2]; this.live(id);
          if (method === "GET" && parts[3] === "events" && parts.length === 4) return this.stream(id, req, res);
          if (method === "POST" && parts[3] === "request" && parts.length === 4) {
            const operation: AgentOperation = await this.body(req, true);
            const run = () => this.request(id, operation);
            const { kind, ...args } = operation ?? {};
            return this.reply(res, 200, READ_OPERATIONS.includes(kind) ? await run() : await this.track(kind, args, run));
          }
          if (method === "GET" && parts[3] === "sessions" && parts.length === 4) return this.reply(res, 200, await this.request(id, { kind: "sessions" }));
          if (method === "GET" && parts[3] === "sessions" && parts[4] && parts.length === 5) return this.reply(res, 200, await this.request(id, { kind: "snapshot", session: parts[4] }));
          if (method === "PATCH" && parts[3] === "sessions" && parts[4] && parts[5] === "state" && parts.length === 6) {
            const { patch, revision } = await this.body(req);
            return this.reply(res, 200, await this.track("patch-state", { session: parts[4], patch }, () =>
              this.request(id, { kind: "patch-state", session: parts[4], patch, revision })));
          }
          if (method === "POST" && parts[3] === "sessions" && parts[4] && parts[5] === "commands" && parts[6] && parts.length === 7) {
            const name = `${parts[4]}.${parts[6]}`;
            if (this.connector.dispatcher.offers(name)) return await this.invoke(req, res, url, name);
            this.authenticate(req);
            if (this.waitsForAck(url)) throw new AgentError("no_acknowledgement", "Only a listed command is acknowledged; call this one without wait=ack");
            const { argument } = await this.body(req, true);
            return this.reply(res, 200, await this.track(name, argument, () =>
              this.request(id, { kind: "command", session: parts[4], command: parts[6], argument })));
          }
        }
        throw new AgentError("not_found", "Unknown endpoint", 404);
      } finally { this.pending--; }
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.end(); return; }
      const e = error as { code?: string; message?: string; status?: number };
      const status = e.status ?? (error instanceof ConnectorError ? FAULT_STATUS[error.code] : undefined) ?? 422;
      try { this.reply(res, status, { error: { code: e.code ?? "operation_failed", message: e.message ?? String(error) } }); } catch { res.writeHead(500); res.end(); }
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
const response = { "200": { description: "Successful result; commands return their actual handler result" }, "202": { description: "wait=ack: the command runs; { operation } names it" }, "400": { description: "Validation error" }, "401": { description: "Trusted execution, an unlisted command or an operation started with the token: bearer token required" }, "403": { description: "Trusted execution: unexpected Host or Origin" }, "404": { description: "Unknown endpoint or command" }, "409": { description: "Command unavailable, or the state was set after the given revision" }, "429": { description: "Command already running" }, "410": { description: "Stale immutable instance id" }, "422": { description: "Handler failed; side effects may have occurred" }, "504": { description: "Not acknowledged or not completed in time; work may still run" } };
/** One route can have several methods. */
function byRoute(entries: [route: string, methods: object][]): Record<string, object> {
  const paths: Record<string, object> = {};
  for (const [route, methods] of entries) paths[route] = { ...paths[route], ...methods };
  return paths;
}
export const agentOpenApi = {
  openapi: "3.1.0", info: { title: "FoveaCam trusted local Agent API", version: AGENT_API_VERSION },
  components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } }, schemas: { Operation: operationSchema } },
  paths: byRoute([
    ["/agent/v1", "get", "Discovery"], ["/agent/v1/openapi.json", "get", "OpenAPI document"],
    ["/agent/v1/contracts", "get", "Session schemas keyed by name"],
    ["/agent/v1/apps", "get", "App catalog (passive)"], ["/agent/v1/instances", "get", "Live immutable instance ids"],
    ["/agent/v1/apps/{appId}/launch", "post", "Open an app: { appId, instance, ready, reason? } once its opening ended, or a refusal by name"],
    ["/agent/v1/commands", "get", "Every callable command of the open app and connected accessories"],
    ["/agent/v1/commands/{command}", "post", "Invoke <provider>.<command> with { argument, ackMs?, doneMs? }; ?wait=ack answers 202 { operation } once it runs; sent with the bearer token, reading or cancelling that operation needs the token too"],
    ["/agent/v1/operations/{operation}", "get", "A call started with ?wait=ack: { status: running | done | error, value? | too_large? | error? }"],
    ["/agent/v1/operations/{operation}", "delete", "Cancel that call and return how it ended"],
    ["/agent/v1/instances/{instanceId}/sessions", "get", "Passive session snapshots"],
    ["/agent/v1/instances/{instanceId}/sessions/{session}", "get", "Passive authoritative snapshot"],
    ["/agent/v1/instances/{instanceId}/sessions/{session}/state", "patch", "Set state by path: { patch: { \"tuning.pan\": 0.2 }, revision }; an object given whole stands for each of its values. Every answer carries the `revision` your next patch is based on, and `set`, the values in force. 409 `stale`: one of its paths was set after your `revision`, by the operator or by an earlier patch of yours. 409 `refused`: a peer claimed one of its paths"],
    ["/agent/v1/instances/{instanceId}/sessions/{session}/commands/{command}", "post", "Invoke command with { argument, ackMs?, doneMs? }, also with ?wait=ack; one the session does not list needs the bearer token and is never acknowledged"],
    ["/agent/v1/instances/{instanceId}/events", "get", "Passive bounded SSE stream"],
    ["/agent/v1/instances/{instanceId}/request", "post", "Orchestrator operations including trusted JS, named command and event-hook patches"],
    ["/agent/v1/execute/main", "post", "Execute trusted JavaScript with full main-process authority"],
  ].map(([route, method, summary]) => [route, { [method]: { summary, ...(/request$|execute/.test(route) ? { security: [{ bearerAuth: [] }] } : /\{command\}$|\{operation\}$/.test(route) ? { security: [{}, { bearerAuth: [] }] } : {}), parameters: [...[...route.matchAll(/\{(\w+)\}/g)].map(match => ({ name: match[1], in: "path", required: true, schema: { type: "string" } })), ...(route.endsWith("/{command}") ? [{ name: "wait", in: "query", required: false, description: "ack: answer 202 once the command runs", schema: { type: "string", enum: ["ack"] } }] : [])], ...(method !== "get" && method !== "delete" ? { requestBody: { content: { "application/json": { schema: route.endsWith("/request") ? { $ref: "#/components/schemas/Operation" } : { type: "object" } } } } } : {}), responses: response } }])),
};
