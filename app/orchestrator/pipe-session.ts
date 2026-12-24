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
 *  shape needed here (a subset of its exports). `advertise` returns the epoch. */
export interface PipeBroker {
  advertise(spec: PipeSpec): number;
  connect(pipeId: string): PipeHandle;
  /** Returns the remaining consumer count; 0 and no effect for an unknown pipe
   *  or an `epoch` that is no longer live. */
  disconnect(pipeId: string, epoch?: number): number;
  drop(pipeId: string): void;
}

/** One consumer's hold on a pipe epoch. `release` is idempotent and never
 *  touches a later epoch of the same id. */
export interface PipeLease {
  readonly handle: PipeHandle;
  release(): void;
}

export function leasePipe(
  broker: Pick<PipeBroker, "connect" | "disconnect">,
  pipeId: string,
): PipeLease {
  const handle = broker.connect(pipeId);
  let released = false;
  return {
    handle,
    release() {
      if (released) return;
      released = true;
      broker.disconnect(pipeId, handle.epoch);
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
  /** Pipes to advertise on build (e.g. static `camera/<serial>/convert`).
   *  Dynamic pipes are added later via the returned `advertise`/`unadvertise`. */
  specs?: PipeSpec[];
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
  advertise(spec: PipeSpec): number; // returns the epoch
  unadvertise(pipeId: string): void;
}

export function pipeSession(deps: PipeSessionDeps): PipeSessionHandle {
  const { broker, specs = [] } = deps;
  const advertised: Record<string, PipeAdvert> = {};
  // Raw connect counts per channel and pipe epoch, so a renderer that went
  // away (reload / crash / abrupt close) has them reconciled. A channel with no
  // ctx isn't tracked (it never had a stable owner).
  type Held = { pipeId: string; epoch: number; count: number };
  const connectLedger = new Map<Channel, Map<string, Held>>();
  const heldKey = (pipeId: string, epoch: number) => `${pipeId}#${epoch}`;
  let srv: ServerSession<typeof pipes>;

  /** Undo every outstanding raw connect a closing channel still holds. */
  function reconcileChannel(ch: Channel): void {
    const held = connectLedger.get(ch);
    if (!held) return;
    connectLedger.delete(ch);
    for (const { pipeId, epoch, count } of held.values())
      for (let i = 0; i < count; i++) broker.disconnect(pipeId, epoch);
  }
  deps.onChannelClosed?.(reconcileChannel);

  function forgetPipe(pipeId: string): void {
    for (const [ch, held] of connectLedger) {
      for (const [key, h] of held) if (h.pipeId === pipeId) held.delete(key);
      if (held.size === 0) connectLedger.delete(ch);
    }
  }

  const push = () => srv.setState("pipes", { ...advertised });
  const advertise = (spec: PipeSpec): number => {
    const epoch = broker.advertise(spec);
    advertised[spec.id] = { spec, epoch };
    push();
    return epoch;
  };
  const unadvertise = (pipeId: string): void => {
    broker.drop(pipeId);
    forgetPipe(pipeId);
    delete advertised[pipeId];
    push();
  };

  const session = defineSession("pipes", pipes, (s) => {
    srv = s;
    for (const spec of specs) {
      advertised[spec.id] = { spec, epoch: broker.advertise(spec) };
    }
    s.setState("pipes", { ...advertised });
    return {
      commands: {
        async connectPipe(
          { pipeId }: { pipeId: string },
          ctx?: CommandContext,
        ): Promise<PipeHandle> {
          if (!advertised[pipeId])
            throw new Error(`pipes: unknown pipeId "${pipeId}"`);
          const handle = broker.connect(pipeId);
          const ch = ctx?.channel;
          if (ch) {
            let held = connectLedger.get(ch);
            if (!held) connectLedger.set(ch, (held = new Map()));
            const key = heldKey(pipeId, handle.epoch);
            const entry = held.get(key) ?? { pipeId, epoch: handle.epoch, count: 0 };
            entry.count += 1;
            held.set(key, entry);
          }
          return handle;
        },
        async disconnectPipe(
          { pipeId, epoch }: { pipeId: string; epoch: number },
          ctx?: CommandContext,
        ): Promise<void> {
          const ch = ctx?.channel;
          if (ch) {
            // Only release a count this channel holds, so a duplicate
            // disconnect never takes another window's consumer.
            const held = connectLedger.get(ch);
            const key = heldKey(pipeId, epoch);
            const entry = held?.get(key);
            if (!entry) return;
            if (--entry.count === 0) held!.delete(key);
            if (held!.size === 0) connectLedger.delete(ch);
          }
          broker.disconnect(pipeId, epoch);
        },

      },
    };
  });

  return {
    session,
    advertise,
    unadvertise,
  };
}
