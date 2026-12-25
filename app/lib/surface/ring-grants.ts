// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The rings a window may read: those that the orchestrator connected for it. The names
// come through the preload; the page never sees that port.
// spec: docs/spec/orchestration/frame-surface.md#isolation
import type { ReaderAddon } from "./ring-reader.js";

/** A grant travels beside the answer that names the ring, so it can arrive just after it. */
export const GRANT_WAIT_MS = 1000;

export class RingGrants {
  private readonly names = new Set<string>();
  private readonly waiting = new Set<() => void>();

  grant(name: string): void {
    this.names.add(name);
    for (const look of [...this.waiting]) look();
  }

  /** The reader for granted rings only. */
  reader(addon: ReaderAddon): ReaderAddon {
    const open = (name: string) => {
      if (!this.names.has(name)) throw new Error(`This window was not granted the ring ${name}.`);
      return addon.open(name);
    };
    return { ...addon, open, readInto: addon.readInto.bind(addon), readSeqInto: addon.readSeqInto.bind(addon), close: addon.close.bind(addon) };
  }

  /** Runs messages in order; one that names a ring holds the rest until its grant, at most `GRANT_WAIT_MS`. */
  gate<T>(ringOf: (message: T) => string | undefined, run: (message: T) => void): (message: T) => void {
    const queue: T[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drain = (refused = false): void => {
      while (queue.length) {
        const name = ringOf(queue[0]!);
        if (name !== undefined && !this.names.has(name) && !refused) {
          timer ??= setTimeout(() => { timer = undefined; drain(true); }, GRANT_WAIT_MS);
          this.waiting.add(look);
          return;
        }
        refused = false;
        run(queue.shift()!);
      }
      clearTimeout(timer);
      timer = undefined;
      this.waiting.delete(look);
    };
    const look = () => drain();
    return (message) => {
      queue.push(message);
      if (queue.length === 1) drain();
    };
  }
}
