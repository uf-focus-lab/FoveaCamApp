// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One end of a connection that carries calls both ways. The hub, every app process and
// every accessory client use this same class.
// spec: docs/spec/orchestration/connector.md#calls

import {
  ConnectorError, connectorError,
  type CallContext, type CallMessage, type ConnectorMessage, type InvokeOptions, type PendingCall,
} from "./types.js";

type InvokeMessage = Extract<CallMessage, { type: "invoke" }>;
/** Calls `ack` right before it starts the command; whatever it throws earlier is a refusal. */
export type InvokeHandler = (call: InvokeMessage, context: CallContext & { ack(): void }) => unknown;

interface Outgoing {
  acked: boolean;
  onAck?(): void;
  settle(): void;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  onProgress?(value: unknown): void;
}

/** Split one `invoke` into its acknowledgement and its completion. */
export function pendingCall<R>(invoke: (options: InvokeOptions) => Promise<R>, options: InvokeOptions = {}): PendingCall<R> {
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  let done!: Promise<R>;
  const acked = new Promise<void>((resolve, reject) => {
    done = invoke({ ...options, signal, onAck: () => { resolve(); options.onAck?.(); } });
    done.catch(reject);
  });
  // A caller may await only one of them, or the second one late.
  acked.catch(() => {});
  return { acked, done, cancel: () => stop.abort() };
}

export class ConnectorEndpoint {
  private nextId = 0;
  private readonly outgoing = new Map<number, Outgoing>();
  private readonly incoming = new Map<number, AbortController>();
  private closed: ConnectorError | null = null;

  constructor(
    private readonly post: (message: ConnectorMessage) => void,
    private readonly handler: InvokeHandler,
  ) {}

  /** Settles at completion or refusal, also after an abort: `signal` only asks it to stop. */
  invoke(command: string, args?: unknown, options: InvokeOptions = {}): Promise<unknown> {
    const { ackMs, doneMs, signal, onAck, onProgress, by } = options;
    if (this.closed) return Promise.reject(this.closed);
    if (signal?.aborted) return Promise.reject(abortFault(signal));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const abort = () => this.post({ type: "cancel", id });
      signal?.addEventListener("abort", abort, { once: true });
      this.outgoing.set(id, { acked: false, onAck, resolve, reject, onProgress, settle: () => signal?.removeEventListener("abort", abort) });
      try {
        this.post({ type: "invoke", id, command, args, ...(ackMs !== undefined && { ackMs }), ...(doneMs !== undefined && { doneMs }), ...(by !== undefined && { by }) });
      } catch (error) {
        this.settle(id)?.reject(error);
      }
    });
  }

  request(command: string, args?: unknown, options?: InvokeOptions): PendingCall {
    return pendingCall(phased => this.invoke(command, args, phased), options);
  }

  /** Every `invoke` is answered by `error`, or by `ack` and then one `done` or `error`, also after `cancel`. */
  receive(message: CallMessage): void {
    if (this.closed) return;
    const call = message.type === "invoke" ? undefined : this.outgoing.get(message.id);
    switch (message.type) {
      case "invoke": return void this.serve(message);
      case "cancel": return this.incoming.get(message.id)?.abort(new ConnectorError("cancelled", "The caller cancelled."));
      case "ack":
        if (!call || call.acked) return;
        call.acked = true;
        return call.onAck?.();
      case "progress": return call?.acked ? call.onProgress?.(message.value) : undefined;
      case "done":
        this.settle(message.id);
        return call?.acked ? call.resolve(message.value) : call?.reject(new ConnectorError("no_ack", "The provider sent done without ack."));
      case "error": return this.settle(message.id)?.reject(connectorError(message));
    }
  }

  close(fault: ConnectorError): void {
    if (this.closed) return;
    this.closed = fault;
    for (const id of [...this.outgoing.keys()]) this.settle(id)?.reject(fault);
    for (const controller of this.incoming.values()) controller.abort(new ConnectorError("cancelled", "The caller left."));
    this.incoming.clear();
  }

  private settle(id: number): Outgoing | undefined {
    const call = this.outgoing.get(id);
    this.outgoing.delete(id);
    call?.settle();
    return call;
  }

  private async serve(message: InvokeMessage): Promise<void> {
    const { id } = message;
    if (this.incoming.has(id)) return this.post({ type: "error", id: null, code: "bad_message", message: `Call ${id} is already running.` });
    const controller = new AbortController();
    this.incoming.set(id, controller);
    const reply = (answer: ConnectorMessage) => { if (this.incoming.get(id) === controller) this.post(answer); };
    try {
      const value = await this.handler(message, {
        signal: controller.signal,
        ack: () => reply({ type: "ack", id }),
        progress: (value) => reply({ type: "progress", id, value }),
      });
      reply({ type: "done", id, value: value ?? null });
    } catch (error) {
      const { code, message: text } = connectorError(error);
      try { reply({ type: "error", id, code, message: text }); } catch { /* the connection is gone */ }
    } finally {
      if (this.incoming.get(id) === controller) this.incoming.delete(id);
    }
  }
}

function abortFault(signal: AbortSignal): ConnectorError {
  return signal.reason instanceof ConnectorError ? signal.reason : new ConnectorError("cancelled", "The call was cancelled.");
}
