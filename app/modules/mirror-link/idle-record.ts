// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a recording says of the idle eyes: how far short of its aim each one stands.
// spec: docs/spec/application/mirror-link.md#recording

import { EYES, type Eye } from "@lib/eyes";
import type { MotionSession } from "@orchestrator/motion-session";
import type { RecordedIdle } from "../../../docs/schema/fovea.js";

type Idle = Omit<RecordedIdle, "atSteadyNs">;

export function createIdleRecord(motion: () => Pick<MotionSession, "lease"> | null) {
  /** The eyes whose last target was a still aim. */
  const still: Record<Eye, boolean> = { L: false, R: false };
  let tell: (record: Idle) => void = () => {};
  let told = "", sending = false;

  function now(): Idle {
    const lease = motion()?.lease;
    const of = (eye: Eye) => still[eye] && lease?.moving(eye).length ? lease.shortfall[eye] : null;
    return { shortfall: { L: of("L"), R: of("R") } };
  }

  /** Something may have changed: told only when it did. */
  function changed(): void {
    if (sending) return;
    const record = now(), key = JSON.stringify(record);
    if (key === told) return;
    told = key;
    tell(record);
  }

  /** Sends `eyes` a target, a still aim or a track, and answers as `follow` does. A refused one leaves the last. */
  function send(eyes: readonly Eye[], isStill: boolean, follow: () => boolean): boolean {
    sending = true;
    try {
      const sent = follow();
      if (sent) for (const eye of eyes) still[eye] = isStill;
      return sent;
    } finally {
      sending = false;
      changed();
    }
  }

  return {
    changed, send,
    /** These eyes have no still aim any more: a scan took them, or they were halted. */
    left(eyes: readonly Eye[] = EYES): void {
      for (const eye of eyes) still[eye] = false;
      changed();
    },
    /** Tells how the eyes stand now, then every change, until the answer is called. */
    follow(fn: (record: Idle) => void): () => void {
      const record = now();
      told = JSON.stringify(record);
      tell = fn;
      fn(record);
      return () => { tell = () => {}; };
    },
  };
}

export type IdleRecord = ReturnType<typeof createIdleRecord>;
