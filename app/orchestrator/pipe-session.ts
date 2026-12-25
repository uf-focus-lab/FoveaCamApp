// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Discovers shared-memory pipes and tracks connections by channel and epoch.
// spec: docs/spec/orchestration/pipes.md#pipe-session

import { defineSession, type CommandContext, type ServerSession } from "./runtime.js";
import type { Channel } from "@lib/orchestrator/protocol.js";
import {
  pipes,
  type PipeSpec,
  type PipeHandle,
  type PipeAdvert,
} from "@lib/orchestrator/pipe-contract.js";

/** The publisher-broker surface the session drives — exactly the `core.Pipe`
 *  shape needed here (a subset of its exports). */
export interface PipeBroker {
  /** `maxHz` is the rate the consumer reads the ring at: every frame when
   *  absent, `NO_RING` when it only taps the producer in process. */
  connect(pipeId: string, maxHz?: number): PipeHandle;
  /** Release a consumer by the `maxHz` it connected with. Returns the remaining
   *  count; no effect for an unknown pipe, an `epoch` that is no longer live or
   *  a rate no consumer holds. */
  disconnect(pipeId: string, epoch?: number, maxHz?: number): number;
  list(): { id: string; spec: PipeSpec; epoch: number }[];
}

/** The rate of a consumer that keeps a producer running without a ring write. */
export const NO_RING = 0;

/** One consumer's hold on a pipe epoch. `release` is idempotent and never
 *  touches a later epoch of the same id. */
export interface PipeLease {
  readonly handle: PipeHandle;
  release(): void;
}

export function leasePipe(
  broker: Pick<PipeBroker, "connect" | "disconnect">,
  pipeId: string,
  maxHz?: number,
): PipeLease {
  const handle = broker.connect(pipeId, maxHz);
  let released = false;
  return {
    handle,
    release() {
      if (released) return;
      released = true;
      broker.disconnect(pipeId, handle.epoch, maxHz);
    },
  };
}

/** Adapt the native `core.Pipe` namespace to `PipeBroker`. The only seam
 *  divergence is `spec.dtype` (native types it as the raw schema `string`; the
 *  contract narrows to the schema `Dtype` — a trusted narrowing since the value
 *  came from the advertised spec). Pure identity at runtime; no core load. */
export const asBroker = (p: typeof import("core/Pipe")): PipeBroker =>
  p as unknown as PipeBroker;

export interface PipeSessionDeps {
  /** The publisher broker — `asBroker(Pipe)` in production, a fake in tests. */
  broker: PipeBroker;
  /** Reconcile the references held by any channel that disconnects. */
  onChannelClosed?(fn: (ch: Channel) => void): () => void;
}

/** The pipe session + its dynamic-lifecycle controls. Sessions/tests
 *  drive `advertise`/`unadvertise` as pipes come and go; each mutates the
 *  seeded `state.pipes` Record so subscribed renderers react. */
export interface PipeSessionHandle {
  session: ServerSession<typeof pipes>;
  /** Publish the pipes the broker holds now: those with a ring to read. */
  sync(): void;
}

export function pipeSession(deps: PipeSessionDeps): PipeSessionHandle {
  const { broker } = deps;
  let advertised: Record<string, PipeAdvert> = {};
  // Raw connects, one rate each, per channel and pipe epoch, so a renderer that went
  // away (reload / crash / abrupt close) has them reconciled. A channel with no
  // ctx isn't tracked (it never had a stable owner).
  type Held = { pipeId: string; epoch: number; rates: (number | undefined)[] };
  const connectLedger = new Map<Channel, Map<string, Held>>();
  const heldKey = (pipeId: string, epoch: number) => `${pipeId}#${epoch}`;
  let srv: ServerSession<typeof pipes>;

  /** Undo every outstanding raw connect a closing channel still holds. */
  function reconcileChannel(ch: Channel): void {
    const held = connectLedger.get(ch);
    if (!held) return;
    connectLedger.delete(ch);
    for (const { pipeId, epoch, rates } of held.values())
      for (const maxHz of rates) broker.disconnect(pipeId, epoch, maxHz);
  }
  deps.onChannelClosed?.(reconcileChannel);

  function forgetPipe(pipeId: string): void {
    for (const [ch, held] of connectLedger) {
      for (const [key, h] of held) if (h.pipeId === pipeId) held.delete(key);
      if (held.size === 0) connectLedger.delete(ch);
    }
  }

  const readable = (): Record<string, PipeAdvert> =>
    Object.fromEntries(broker.list().flatMap(({ id, spec, epoch }) => {
      // The native spec states an unset maximum as 0.
      const stated = Object.fromEntries(Object.entries(spec).filter(([key, value]) => value || !key.startsWith("max")));
      return spec.ringDepth ? [[id, { spec: stated as PipeSpec, epoch }]] : [];
    }));
  const sync = (): void => {
    const now = readable();
    const gone = Object.keys(advertised).filter((id) => now[id]?.epoch !== advertised[id]!.epoch);
    if (!gone.length && Object.keys(now).length === Object.keys(advertised).length) return;
    for (const id of gone) forgetPipe(id);
    advertised = now;
    srv.setState("pipes", { ...advertised });
  };

  const session = defineSession("pipes", pipes, (s) => {
    srv = s;
    advertised = readable();
    s.setState("pipes", { ...advertised });
    return {
      commands: {
        async connectPipe(
          { pipeId, maxHz }: { pipeId: string; maxHz?: number },
          ctx?: CommandContext,
        ): Promise<PipeHandle> {
          if (!advertised[pipeId])
            throw new Error(`pipes: unknown pipeId "${pipeId}"`);
          const handle = broker.connect(pipeId, maxHz);
          const ch = ctx?.channel;
          if (ch) {
            let held = connectLedger.get(ch);
            if (!held) connectLedger.set(ch, (held = new Map()));
            const key = heldKey(pipeId, handle.epoch);
            const entry = held.get(key) ?? { pipeId, epoch: handle.epoch, rates: [] };
            entry.rates.push(maxHz);
            held.set(key, entry);
          }
          return handle;
        },
        async disconnectPipe(
          { pipeId, epoch, maxHz }: { pipeId: string; epoch: number; maxHz?: number },
          ctx?: CommandContext,
        ): Promise<void> {
          const ch = ctx?.channel;
          if (ch) {
            // Only release a connect this channel holds, so a duplicate
            // disconnect never takes another window's consumer.
            const held = connectLedger.get(ch);
            const key = heldKey(pipeId, epoch);
            const entry = held?.get(key);
            const at = entry?.rates.indexOf(maxHz) ?? -1;
            if (!entry || at < 0) return;
            entry.rates.splice(at, 1);
            if (entry.rates.length === 0) held!.delete(key);
            if (held!.size === 0) connectLedger.delete(ch);
          }
          broker.disconnect(pipeId, epoch, maxHz);
        },

      },
    };
  });

  return {
    session,
    sync,
  };
}
