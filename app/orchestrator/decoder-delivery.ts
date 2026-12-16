import { createDecoderEyePacker, type DecoderEyePatch, type DecoderEyes } from "../lib/decoder-transport.js";
import { report } from "./diagnostics.js";

type Delivery = {
  inflight: number;
  current: DecoderEyes;
  pending?: Partial<DecoderEyes>;
  failed?: boolean;
  pack: ReturnType<typeof createDecoderEyePacker>;
};

/** Renderer credit is independent of vision-worker credit. Keep at most one
 * message on each renderer port and one merged latest eye patch on the host. */
export class DecoderDelivery<Peer> {
  private sequence = 0;
  private readonly peers = new Map<Peer, Delivery>();
  constructor(private readonly send: (peer: Peer, id: number, eyes: DecoderEyePatch) => void) {}

  subscribe(peer: Peer, eyes: DecoderEyes): void {
    this.peers.set(peer, { inflight: 0, current: eyes, pack: createDecoderEyePacker() });
    this.offer(peer, eyes);
  }

  offer(peer: Peer, eyes: Partial<DecoderEyes>): void {
    const state = this.peers.get(peer);
    if (!state || !Object.keys(eyes).length) return;
    state.current = { ...state.current, ...eyes };
    if (state.inflight) {
      state.pending = { ...state.pending, ...eyes };
    } else {
      state.inflight = ++this.sequence;
      const next = state.pending ? { ...state.pending, ...eyes } : eyes;
      delete state.pending;
      try {
        this.send(peer, state.inflight, state.pack(next));
        state.failed = false;
      } catch (error) {
        // There is no message to acknowledge. Keep a full seed for the next offer.
        state.inflight = 0;
        state.pending = state.current;
        state.pack = createDecoderEyePacker();
        if (!state.failed) report("mirror-link", `Pixels renderer delivery failed: ${String(error)}`);
        state.failed = true;
      }
    }
  }

  acknowledge(peer: Peer, id: number, reseed?: DecoderEyes): void {
    const state = this.peers.get(peer);
    if (!state || !state.inflight || state.inflight !== id) return;
    state.inflight = 0;
    const pending = reseed ?? state.pending;
    delete state.pending;
    if (reseed) state.pack = createDecoderEyePacker();
    if (pending) this.offer(peer, pending);
  }

  unsubscribe(peer: Peer): void { this.peers.delete(peer); }
  clear(): void { this.peers.clear(); }
}
