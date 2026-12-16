// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { CheckerCapture, CheckerReadout } from "@lib/checker-decoder";
import type { KernelFrame } from "./vision-kernel";

/** One SHM destination and one retained buffer. A read that loses its seqlock
 * can overwrite part of the destination before the addon reports failure. */
export class CheckerFrameBuffer {
  private spare: Uint8Array;
  private held: { frame: KernelFrame; readout: CheckerReadout } | null = null;

  constructor(public destination: Uint8Array) {
    this.spare = new Uint8Array(destination.byteLength);
  }

  get contextId(): string | undefined {
    return this.held?.readout.source.contextId;
  }

  clear(): void {
    this.held = null;
  }

  hold(frame: KernelFrame, readout: CheckerReadout): void {
    if (!readout.ok || frame.mat.buffer !== this.destination.buffer ||
        frame.seq !== readout.source.seq ||
        (frame.seqExact !== undefined && frame.seqExact !== readout.source.seqExact)) return;
    this.held = { frame, readout };
    [this.destination, this.spare] = [this.spare, this.destination];
  }

  capture(role: string, contextId: string, sequence?: string): CheckerCapture | null {
    const held = this.held;
    if (!held || held.readout.source.contextId !== contextId ||
        (sequence !== undefined && held.readout.source.seqExact !== sequence)) return null;
    const { psf: _psf, ...readout } = held.readout;
    return {
      role, readout, channels: held.frame.mat.channels,
      pixels: new Uint8Array(held.frame.mat),
      systemTimestampExact: held.frame.systemTimestampExact,
    };
  }
}
