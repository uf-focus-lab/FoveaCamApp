// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A target drag that ends engages the vergence loop once its turn on the queue comes, unless
// something else was asked for since. spec: docs/spec/application/mirror-link.md#targeting

export function createDragRelease({ idle, engage, queue }: {
  /** The cameras are leased and no scan runs or is asked for. */
  idle(): boolean;
  /** Starts the loop on the target of intent `target`; answers whether it runs. */
  engage(target: number): boolean;
  /** The session's one queue. */
  queue(op: () => Promise<void>): Promise<void>;
}) {
  let intents = 0;
  return {
    /** Something else was asked for: a release still waiting for its turn is void. */
    supersede(): void { intents++; },
    async release(): Promise<boolean> {
      if (!idle()) return false;
      const target = intents;
      let engaged = false;
      await queue(async () => {
        if (target === intents && idle()) engaged = engage(target);
      });
      return engaged;
    },
  };
}
