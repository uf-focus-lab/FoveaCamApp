// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a recording says of the idle eyes: where each is aimed, and how far short of that it stands.
// spec: docs/spec/application/mirror-link.md#recording

import { EYES, type Eye } from "@lib/eyes";
import type { Point2d } from "core/Geometry";
import type { MotionSession } from "@orchestrator/motion-session";
import type { RecordedIdle } from "../../../docs/schema/fovea.js";

type Idle = Omit<RecordedIdle, "atSteadyNs">;

export function createIdleRecord(motion: () => Pick<MotionSession, "lease"> | null) {
  /** The still aim last sent to each eye; null when it has none. */
  const aims: Record<Eye, Point2d | null> = { L: null, R: null };
  let tell: (record: Idle) => void = () => {};
  let told = "", sending = false;

  function now(): Idle {
    const lease = motion()?.lease;
    const of = (eye: Eye) => {
      const aim = aims[eye];
      return aim && lease?.moving(eye).length ? { aim, shortfall: lease.shortfall[eye] } : { aim: null, shortfall: null };
    };
    const L = of("L"), R = of("R");
    return { aim: { L: L.aim, R: R.aim }, shortfall: { L: L.shortfall, R: R.shortfall } };
  }

  /** Something may have changed: told only when it did. */
  function changed(): void {
    if (sending) return;
    const record = now(), key = JSON.stringify(record);
    if (key === told) return;
    told = key;
    tell(record);
  }

  /** Sends these eyes a target, a still aim or a track (null), and answers as `follow` does. A refused one leaves the last. */
  function send(targets: Partial<Record<Eye, Point2d | null>>, follow: () => boolean): boolean {
    sending = true;
    try {
      const sent = follow();
      if (sent) Object.assign(aims, targets);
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
      for (const eye of eyes) aims[eye] = null;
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
