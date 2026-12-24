// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The registry of callable commands and the one path every call takes.
// spec: docs/spec/orchestration/connector.md#rules

import { validateSchema } from "../agent/schema.js";
import type { OperationLog } from "./log.js";
import {
  ConnectorError, DEFAULT_CALL_TIMEOUT_MS,
  type CommandList, type ConnectorCommand, type InvokeOptions,
} from "./types.js";

export const PROVIDER_NAME = /^[A-Za-z0-9][\w-]{0,63}$/;
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;

/** Where a provider's calls go. A name belongs to one route at a time. */
export interface ProviderRoute {
  /** What a call sees when this provider leaves. */
  readonly goneCode: "peer_gone" | "app_closed";
  call(command: string, args: unknown, options: InvokeOptions): Promise<unknown>;
}

interface Provider {
  route: ProviderRoute;
  commands: ConnectorCommand[];
}

/** Held until the handler returns, even when its caller was answered earlier. */
interface Call {
  seq: number;
  who: string;
  provider: string;
  stop: AbortController;
}

export class ConnectorDispatcher {
  private readonly providers = new Map<string, Provider>();
  private readonly calls = new Map<string, Call>();

  constructor(
    private readonly log: OperationLog,
    private readonly onList: (changed: CommandList, route: ProviderRoute) => void = () => {},
    private readonly onReturned: () => void = () => {},
  ) {}

  /** The provider's whole list, replacing its previous one. */
  register(name: string, route: ProviderRoute, commands: ConnectorCommand[]): void {
    const owner = this.providers.get(name)?.route;
    if (owner && owner !== route) this.drop(name, owner);
    this.providers.set(name, { route, commands });
    this.onList({ peer: name, list: commands }, route);
  }

  /** Its commands vanish, calls to it fail, and calls it made are cancelled. */
  drop(name: string, route: ProviderRoute): void {
    if (this.providers.get(name)?.route !== route) return;
    this.providers.delete(name);
    for (const { who, provider, stop } of [...this.calls.values()]) {
      if (provider === name) stop.abort(new ConnectorError(route.goneCode, `${name} left before it answered.`));
      else if (who === name) stop.abort(new ConnectorError("cancelled", `${name} left.`));
    }
    this.onList({ peer: name, list: [] }, route);
  }

  /** Stop the running call logged as `seq`, whoever started it. */
  cancel(seq: number, who: string): void {
    const call = [...this.calls.values()].find(c => c.seq === seq && !c.stop.signal.aborted);
    if (!call) throw new Error(`Operation ${seq} is not a running command.`);
    call.stop.abort(new ConnectorError("cancelled", `Cancelled by ${who}.`));
  }

  /** Whether this `<provider>.<command>` is listed, callable now or not. */
  offers(command: string): boolean {
    return [...this.providers].some(([peer, p]) => p.commands.some(c => `${peer}.${c.name}` === command));
  }

  lists(except?: ProviderRoute): CommandList[] {
    return [...this.providers].filter(([, p]) => p.route !== except).map(([peer, p]) => ({ peer, list: p.commands }));
  }

  /** Commands that were stopped and whose handler has not returned: a call now gets `busy`. */
  stopping(): Set<string> {
    return new Set([...this.calls].filter(([, { stop }]) => stop.signal.aborted).map(([command]) => command));
  }

  async invoke(who: string, command: string, args: unknown, options: InvokeOptions = {}): Promise<unknown> {
    const record = this.log.start(who, command, args);
    try {
      const value = await this.run(record.seq, who, command, args, {
        ...options,
        onProgress: (value) => { record.progress(value); options.onProgress?.(value); },
      });
      record.done(value);
      return value;
    } catch (error) {
      record.fail(error);
      throw error;
    }
  }

  private async run(seq: number, who: string, command: string, args: unknown, options: InvokeOptions): Promise<unknown> {
    const { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal, onProgress } = options;
    const dot = command.indexOf(".");
    const provider = command.slice(0, Math.max(0, dot)), local = command.slice(dot + 1);
    const target = this.providers.get(provider);
    const entry = target?.commands.find(c => c.name === local);
    if (!target || !entry) throw new ConnectorError("unknown_command", `No command ${command}.`);
    if (entry.unavailable !== null) throw new ConnectorError("unavailable", entry.unavailable);
    const mismatch = validateSchema(entry.args ?? true, args);
    if (mismatch) throw new ConnectorError("invalid_args", mismatch);
    if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) throw new ConnectorError("invalid_args", "timeoutMs must be above 0 and at most 24 h.");
    const running = this.calls.get(command);
    if (running) throw new ConnectorError("busy", running.stop.signal.aborted
      ? `${command} was stopped but has not returned yet.` : `${command} is already running.`);

    const stop = new AbortController();
    const stopped = new Promise<never>((_resolve, reject) =>
      stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }));
    const cancel = () => stop.abort(new ConnectorError("cancelled", "The caller cancelled."));
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => stop.abort(new ConnectorError("timeout", `No answer within ${timeoutMs} ms.`)), timeoutMs);
    const call: Call = { seq, who, provider, stop };
    this.calls.set(command, call);
    const answer = target.route.call(local, args, {
      signal: stop.signal,
      onProgress: (value) => { if (!stop.signal.aborted) onProgress?.(value); },
    }).finally(() => { this.calls.delete(command); this.onReturned(); });
    try {
      return await Promise.race([stopped, answer]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }
}
