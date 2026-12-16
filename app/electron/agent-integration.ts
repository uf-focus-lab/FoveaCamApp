import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentError, type AgentEnableOptions, type AgentOperation } from "../lib/agent/types";
import type { InstanceView } from "./orchestrator-instances";
import { exactHttpOrigin } from "./utility-http-access";

/** An explicit CLI flag is the only startup opt-in; never read this from settings. */
export function agentCliStartup(argv: string[]): { agent: AgentEnableOptions; listener: { port?: number; lan?: boolean } } | null {
  const enabled = argv.includes("--agent-api");
  const values = (name: string) => argv.filter(a => a.startsWith(`${name}=`)).map(a => a.slice(name.length + 1));
  const ports = values("--agent-api-port"), hosts = values("--agent-api-host"), origins = values("--agent-api-origin");
  if (!enabled) {
    if (ports.length || hosts.length || origins.length) throw new Error("Agent API options require --agent-api");
    return null;
  }
  if (ports.length > 1 || hosts.length > 1) throw new Error("Duplicate Agent API host/port");
  const host = hosts[0] ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "0.0.0.0") throw new Error("Agent API host must be 127.0.0.1 or 0.0.0.0");
  const port = ports.length ? Number(ports[0]) : 0;
  if ((ports.length && !/^\d+$/.test(ports[0])) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Agent API port");
  if (!origins.every(exactHttpOrigin)) throw new Error("Invalid Agent API origin");
  const lan = host === "0.0.0.0";
  return {
    agent: { lan, port, allowedOrigins: origins },
    listener: { ...(ports.length ? { port } : {}), ...(hosts.length ? { lan } : {}) },
  };
}

export function agentCliOptions(argv: string[]): AgentEnableOptions | null {
  return agentCliStartup(argv)?.agent ?? null;
}
export function withoutAgentCliOptions(argv: string[]): string[] {
  return argv.filter(a => a !== "--agent-api" && !a.startsWith("--agent-api-"));
}

/** Bounded authoritative RPC, pinned to the exact immutable instance ID. */
export class AgentInstanceRequests {
  private seq = 0;
  private readonly pending = new Map<number, { instance: string; resolve(value: unknown): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private readonly lookup: (id: string) => InstanceView | null, private readonly timeoutMs = 10_000) {}
  request(instance: string, operation: AgentOperation): Promise<unknown> {
    const target = this.lookup(instance);
    if (!target || target.phase !== "live") return Promise.reject(new AgentError("stale_instance", "Instance is no longer live", 410));
    if (this.pending.size >= 16) return Promise.reject(new AgentError("busy", "Too many pending agent requests", 429));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new AgentError("timeout", "Instance request deadline exceeded; side effects may have occurred", 504)); }, this.timeoutMs);
      this.pending.set(id, { instance, resolve, reject, timer });
      try { target.proc.postMessage({ type: "agent:request", id, operation }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  receive(instance: string, data: unknown): boolean {
    const msg = data as { type?: string; id?: number; ok?: boolean; value?: unknown; error?: { code?: string; message?: string; status?: number } };
    if (msg?.type !== "agent:result") return false;
    const pending = this.pending.get(msg.id!);
    if (!pending || pending.instance !== instance) return true;
    this.pending.delete(msg.id!); clearTimeout(pending.timer);
    if (msg.ok) pending.resolve(msg.value);
    else pending.reject(new AgentError(msg.error?.code ?? "operation_failed", msg.error?.message ?? "Operation failed", msg.error?.status ?? 422));
    return true;
  }
  rejectInstance(instance: string): void { this.rejectWhere(p => p.instance === instance, new AgentError("stale_instance", "Instance exited", 410)); }
  disable(): void { this.rejectWhere(() => true, new AgentError("disabled", "Agent API disabled", 503)); }
  private rejectWhere(match: (pending: { instance: string }) => boolean, error: Error): void {
    for (const [id, pending] of this.pending) if (match(pending)) { this.pending.delete(id); clearTimeout(pending.timer); pending.reject(error); }
  }
}

/** Trusted main JavaScript; this intentionally provides no sandbox or rollback. */
export class AgentMainExecution {
  private readonly cleanups = new Map<string, () => unknown>();
  private outstanding = 0;
  constructor(private readonly context: () => Record<string, unknown>) {}
  async execute(code: string): Promise<unknown> {
    if (this.outstanding >= 4) throw new AgentError("execution_limit", "At most four main executions may remain outstanding", 429);
    this.outstanding++;
    try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    return await new AsyncFunction("api", code)({
      ...this.context(),
      registerCleanup: (name: string, fn: () => unknown) => {
        if (typeof name !== "string" || !name || typeof fn !== "function" || this.cleanups.has(name) || this.cleanups.size >= 64)
          throw new AgentError("invalid_cleanup", "Cleanup names must be unique (maximum 64)");
        this.cleanups.set(name, fn);
      },
    });
    } finally { this.outstanding--; }
  }
  async cleanup(): Promise<void> {
    const callbacks = [...this.cleanups.values()]; this.cleanups.clear();
    // Stop waiting for arbitrary async callbacks; this cannot interrupt trusted code.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(callbacks.map(fn => Promise.resolve().then(fn))),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  }
}

/** Only exact built-in entry documents may configure trusted execution. Query/hash are window state. */
export function isTrustedAgentURL(rawURL: string, rendererRoot: string, entries: readonly string[], devURL?: string): boolean {
  try {
    const url = new URL(rawURL);
    if (url.username || url.password) return false;
    if (devURL) {
      const base = new URL(devURL);
      return url.origin === base.origin && entries.some(entry => url.pathname === new URL(entry, base).pathname);
    }
    if (url.protocol !== "file:") return false;
    const filename = path.resolve(fileURLToPath(url));
    return entries.some(entry => filename === path.resolve(rendererRoot, entry));
  } catch { return false; }
}
