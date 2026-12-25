// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The registry of callable commands and the one path every call takes.
// spec: docs/spec/orchestration/connector.md#rules

import { validateSchema } from "../agent/schema.js";
import type { OperationLog, OperationRecord } from "./log.js";
import { pendingCall } from "./endpoint.js";
import {
  ConnectorError, DEFAULT_ACK_MS, DEFAULT_DONE_MS,
  type CommandList, type ConnectorCommand, type InvokeOptions, type PendingCall,
} from "./types.js";

export const PROVIDER_NAME = /^[A-Za-z0-9][\w-]{0,63}$/;
const MAX_WAIT_MS = 24 * 60 * 60_000;

/** Where a provider's calls go. A name belongs to one route at a time. */
export interface ProviderRoute {
  /** What a call sees when this provider leaves. */
  readonly goneCode: "peer_gone" | "app_closed";
  /** `options.onAck` must come from the provider itself: the dispatcher never acknowledges for it. */
  call(command: string, args: unknown, options: InvokeOptions): Promise<unknown>;
}

interface Provider {
  route: ProviderRoute;
  commands: ConnectorCommand[];
}

/** Held until the handler returns, even when its caller was answered earlier. */
interface Call {
  /** Its number in the log; null = not logged. */
  seq: number | null;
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

  invoke(who: string, command: string, args: unknown, options?: InvokeOptions): Promise<unknown> {
    return this.logged(this.log.start(who, command, args), who, command, args, options);
  }

  /** A call the app repeats by itself: every rule holds, and the log leaves it out. */
  repeat(who: string, command: string, args: unknown, options: InvokeOptions = {}): Promise<unknown> {
    return this.run(null, who, command, args, options);
  }

  /** `seq` is the call's number in the log, for `cancel`. */
  request(who: string, command: string, args: unknown, options?: InvokeOptions): PendingCall & { seq: number } {
    const record = this.log.start(who, command, args);
    return { seq: record.seq, ...pendingCall(phased => this.logged(record, who, command, args, phased), options) };
  }

  private async logged(record: OperationRecord, who: string, command: string, args: unknown, options: InvokeOptions = {}): Promise<unknown> {
    try {
      const value = await this.run(record.seq, who, command, args, {
        ...options,
        onAck: () => { record.acked(); options.onAck?.(); },
        onProgress: (value) => { record.progress(value); options.onProgress?.(value); },
      });
      record.done(value);
      return value;
    } catch (error) {
      record.fail(error);
      throw error;
    }
  }

  private async run(seq: number | null, who: string, command: string, args: unknown, options: InvokeOptions): Promise<unknown> {
    const { ackMs = DEFAULT_ACK_MS, doneMs = DEFAULT_DONE_MS, signal, onAck, onProgress } = options;
    const dot = command.indexOf(".");
    const provider = command.slice(0, Math.max(0, dot)), local = command.slice(dot + 1);
    const target = this.providers.get(provider);
    const entry = target?.commands.find(c => c.name === local);
    if (!target || !entry) throw new ConnectorError("unknown_command", `No command ${command}.`);
    if (entry.unavailable !== null) throw new ConnectorError("unavailable", entry.unavailable);
    const mismatch = validateSchema(entry.args ?? true, args);
    if (mismatch) throw new ConnectorError("invalid_args", mismatch);
    if (!(Number.isFinite(ackMs) && ackMs > 0 && ackMs <= MAX_WAIT_MS)) throw new ConnectorError("invalid_args", "ackMs must be above 0 and at most 24 h.");
    if (!(Number.isFinite(doneMs) && doneMs >= 0 && doneMs <= MAX_WAIT_MS)) throw new ConnectorError("invalid_args", "doneMs must be 0 for no limit, or at most 24 h.");
    const running = this.calls.get(command);
    if (running) throw new ConnectorError("busy", running.stop.signal.aborted
      ? `${command} was stopped but has not returned yet.` : `${command} is already running.`);

    const stop = new AbortController();
    const stopped = new Promise<never>((_resolve, reject) =>
      stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }));
    const cancel = () => stop.abort(new ConnectorError("cancelled", "The caller cancelled."));
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const stopAfter = (ms: number, code: "no_ack" | "timeout", missing: string) =>
      setTimeout(() => stop.abort(new ConnectorError(code, `${missing} within ${ms} ms.`)), ms);
    let timer: ReturnType<typeof setTimeout> | undefined = stopAfter(ackMs, "no_ack", "No acknowledgement");
    const call: Call = { seq, who, provider, stop };
    this.calls.set(command, call);
    const answer = target.route.call(local, args, {
      signal: stop.signal,
      onAck: () => {
        if (stop.signal.aborted) return;
        clearTimeout(timer);
        timer = doneMs ? stopAfter(doneMs, "timeout", "Acknowledged but not completed") : undefined;
        onAck?.();
      },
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
