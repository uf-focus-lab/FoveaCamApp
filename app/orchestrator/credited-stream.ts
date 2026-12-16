// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import type { CreditedStream } from "@lib/orchestrator/protocol.js";

type Value = Record<string, unknown>;
type Delivery = {
  inflight: number;
  current: Value;
  pending?: Value;
  failed?: boolean;
  pack: (patch: Value) => unknown;
};

/** Renderer credit, independent of producer credit: at most one message on
 *  each peer and one merged pending patch on the host. */
export class CreditedDelivery<Peer> {
  private sequence = 0;
  private readonly peers = new Map<Peer, Delivery>();
  constructor(
    private readonly codec: CreditedStream,
    private readonly send: (peer: Peer, id: number, wire: unknown) => void,
    private readonly fail: (message: string) => void,
  ) {}

  has(peer: Peer): boolean { return this.peers.has(peer); }

  subscribe(peer: Peer, value: Value): void {
    this.peers.set(peer, { inflight: 0, current: value, pack: this.codec.packer() });
    this.offer(peer, value);
  }

  /** Offer the changed fields to every subscribed peer. */
  publish(patch: Value): void {
    for (const peer of this.peers.keys()) this.offer(peer, patch);
  }

  offer(peer: Peer, patch: Value): void {
    const state = this.peers.get(peer);
    if (!state || !Object.keys(patch).length) return;
    state.current = { ...state.current, ...patch };
    if (state.inflight) {
      state.pending = { ...state.pending, ...patch };
      return;
    }
    state.inflight = ++this.sequence;
    const next = state.pending ? { ...state.pending, ...patch } : patch;
    delete state.pending;
    try {
      this.send(peer, state.inflight, state.pack(next));
      state.failed = false;
    } catch (error) {
      // Nothing to acknowledge: hold a full value for the next offer.
      state.inflight = 0;
      state.pending = state.current;
      state.pack = this.codec.packer();
      if (!state.failed) this.fail(`renderer delivery failed: ${String(error)}`);
      state.failed = true;
    }
  }

  acknowledge(peer: Peer, id: number, reseed: boolean): void {
    const state = this.peers.get(peer);
    if (!state || !state.inflight || state.inflight !== id) return;
    state.inflight = 0;
    const pending = reseed ? state.current : state.pending;
    delete state.pending;
    if (reseed) state.pack = this.codec.packer();
    if (pending) this.offer(peer, pending);
  }

  unsubscribe(peer: Peer): boolean { return this.peers.delete(peer); }
}

/** The fields of `next` that differ from `previous` by identity. */
export function changedFields(previous: Value | undefined, next: Value): Value {
  const changed: Value = {};
  for (const key of Object.keys(next)) if (next[key] !== previous?.[key]) changed[key] = next[key];
  return changed;
}
