import { AgentError, type AgentOperation } from "../lib/agent/types.js";
import type { Hub } from "./runtime.js";
import { summarizeAgentEvent } from "./agent-event-summary.js";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;
/** Sessions are observed from an `events` request until this long after the last
 * one; the SSE stream asks every 500 ms. */
export const LISTENER_IDLE_MS = 10_000;

/** Trusted code has full orchestrator authority. This is deliberately not a sandbox.
 * Async deadlines stop waiting; synchronous JS/native work cannot be interrupted. */
export class AgentRuntime {
  private readonly events: { sequence: number; time: number; value: unknown; bytes: number }[] = [];
  /** The first sequence stands for everything before the first read. */
  private sequence = 1;
  private eventBytes = 0;
  /** The newest sequence no longer kept. */
  private dropped = 1;
  private unobserve: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly hooks = new Map<string, { revision: number; session: string; dispose: () => void }>();
  private readonly hookRevisions = new Map<string, number>();
  private readonly cleanups = new Map<string, () => unknown>();
  private activeExecutions = 0;
  constructor(private readonly hub: Hub) {}
  private listen(): void {
    this.unobserve ??= this.hub.observeAgent(value => this.emit(value));
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.unlisten(), LISTENER_IDLE_MS);
    this.idleTimer.unref?.();
  }
  /** A cursor from before now reads a gap: later events may be missed. */
  private unlisten(): void {
    clearTimeout(this.idleTimer);
    if (!this.unobserve) return;
    this.unobserve();
    this.unobserve = null;
    this.events.length = 0;
    this.eventBytes = 0;
    this.dropped = ++this.sequence;
  }
  private emit(value: unknown): void {
    let encoded: string;
    try { encoded = JSON.stringify(summarizeAgentEvent(value), (_key, v) => typeof v === "bigint" ? { $bigint: String(v) } : v); }
    catch { encoded = JSON.stringify({ kind: "unserializable-event" }); }
    if (Buffer.byteLength(encoded) > 128 * 1024) encoded = JSON.stringify({ kind: "event-too-large", omitted: true });
    const event = { sequence: ++this.sequence, time: Date.now(), value: JSON.parse(encoded), bytes: Buffer.byteLength(encoded) };
    this.events.push(event); this.eventBytes += event.bytes;
    while (this.events.length > 256 || this.eventBytes > 2 * 1024 * 1024) {
      const removed = this.events.shift()!;
      this.eventBytes -= removed.bytes;
      this.dropped = removed.sequence;
    }
  }
  private async runTrusted(run: () => Promise<unknown>): Promise<unknown> {
    if (this.activeExecutions >= 4) throw new AgentError("execution_limit", "At most four trusted executions may run", 429);
    this.activeExecutions++;
    try { return await run(); } finally { this.activeExecutions--; }
  }

  private code(code: string): void {
    if (typeof code !== "string" || code.length > 64 * 1024) throw new AgentError("invalid_code", "Code must be a string of at most 64 KiB");
  }
  private context() {
    return {
      hub: this.hub,
      session: (name: string) => this.hub.agentSession(name),
      /** Register explicit compensating cleanup. Does not reverse arbitrary side effects. */
      registerCleanup: (name: string, cleanup: () => unknown) => {
        if (typeof name !== "string" || typeof cleanup !== "function") throw new Error("Expected a cleanup name and function");
        if (this.cleanups.size >= 64 && !this.cleanups.has(name)) throw new Error("Cleanup limit reached");
        if (this.cleanups.has(name)) throw new Error("Cleanup already registered; remove it first");
        this.cleanups.set(name, cleanup);
      },
    };
  }
  async request(operation: AgentOperation): Promise<unknown> {
    if (!operation || typeof operation !== "object") throw new AgentError("invalid_operation", "Expected an operation");
    switch (operation.kind) {
      case "sessions": return this.hub.agentSessions();
      case "snapshot": return this.hub.agentSession(operation.session).agentSnapshot();
      case "patch-state": return this.hub.agentSession(operation.session).agentPatchState(operation.patch, operation.revision);
      case "command": return this.hub.agentSession(operation.session).agentCommand(operation.command, operation.argument);
      case "events": this.listen(); return { sequence: this.sequence, gap: operation.after !== undefined && operation.after < this.dropped, events: this.events.filter(e => e.sequence > (operation.after ?? 0)).map(({ bytes: _bytes, ...event }) => event) };
      case "patch-command": {
        this.code(operation.code);
        const compiled = new AsyncFunction("api", "argument", "context", operation.code);
        return this.hub.agentSession(operation.session).agentPatchCommand(operation.command, (argument, context) => this.runTrusted(() => compiled(this.context(), argument, context)), operation.revision);
      }
      case "remove-patch": return this.hub.agentSession(operation.session).agentPatchCommand(operation.command, null, operation.revision);
      case "patch-hook": {
        this.code(operation.code);
        if (typeof operation.name !== "string" || !operation.name || operation.name.length > 128) throw new AgentError("invalid_hook", "Expected a hook name of 1–128 characters");
        const current = this.hookRevisions.get(operation.name) ?? 0;
        if (operation.revision !== undefined && operation.revision !== current) throw new AgentError("revision_conflict", `Current hook revision ${current}`, 409);
        if (this.hooks.size >= 32 && !this.hooks.has(operation.name)) throw new AgentError("hook_limit", "At most 32 hooks are allowed", 429);
        const session = this.hub.agentSession(operation.session);
        const compiled = new AsyncFunction("api", "event", operation.code);
        this.hooks.get(operation.name)?.dispose();
        let running = false;
        const dispose = session.observeAgent(event => {
          // Coalesce while a hook is running; never build an unbounded queue.
          if (running) return;
          running = true;
          void this.runTrusted(() => compiled(this.context(), event)).catch(error => this.emit({ kind: "hook-error", name: operation.name, message: String(error) })).finally(() => { running = false; });
        });
        this.hooks.set(operation.name, { revision: current + 1, session: operation.session, dispose });
        this.hookRevisions.set(operation.name, current + 1);
        return { name: operation.name, revision: current + 1 };
      }
      case "remove-hook": {
        const current = this.hookRevisions.get(operation.name) ?? 0;
        if (operation.revision !== undefined && operation.revision !== current) throw new AgentError("revision_conflict", `Current hook revision ${current}`, 409);
        this.hooks.get(operation.name)?.dispose(); this.hooks.delete(operation.name);
        this.hookRevisions.set(operation.name, current + 1);
        return { name: operation.name, revision: current + 1, removed: true };
      }
      case "patches": return { commands: this.hub.agentPatches(), hooks: [...this.hooks].map(([name, h]) => ({ name, revision: h.revision, session: h.session })), cleanups: [...this.cleanups.keys()] };
      case "execute": {
        this.code(operation.code);
        return this.runTrusted(() => new AsyncFunction("api", operation.code)(this.context()));
      }
      case "cleanup": return this.cleanup();
      default: throw new AgentError("unknown_operation", "Unknown agent operation", 404);
    }
  }
  async cleanup(): Promise<unknown> {
    this.unlisten();
    this.hub.agentCleanup();
    for (const hook of this.hooks.values()) hook.dispose(); this.hooks.clear();
    const errors: string[] = [];
    const callbacks = [...this.cleanups];
    this.cleanups.clear();
    // Start every callback before waiting; one hung callback must not strand others.
    const completions = callbacks.map(([name, cleanup]) => Promise.resolve().then(cleanup).catch(error => { errors.push(`${name}: ${String(error)}`); }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.allSettled(completions),
        new Promise<void>(resolve => { timer = setTimeout(() => { timedOut = true; resolve(); }, 1500); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }

    return { cleaned: true, errors: [...errors], timedOut, runningExecutions: this.activeExecutions, sideEffectsReversed: false };
  }
  dispose(): void { void this.cleanup(); this.events.length = 0; }
}
