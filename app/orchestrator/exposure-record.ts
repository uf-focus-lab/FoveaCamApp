// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Exposure records for recordings: the motion thread's record split per eye,
// converted to host time once, and joined with the recorded frame it produced.
// spec: docs/spec/orchestration/capture-recording.md#exposure-records

import type { ExposureEye, ExposureRecord } from "core/Motion";
import type { CommandSegment, FoveaEye, MotionExposureRecord } from "@src/viewer/motion-record";
import { usToNs } from "@lib/util/time";

export type Lane = "L" | "R";

const STREAM_OF: Record<Lane, FoveaEye> = { L: "left", R: "right" };

/** One eye of an exposure before it meets its frame. `anchorNs` is the host
 *  time its frame's capture timestamp should land near; `pulseNs` the trigger
 *  pulse width. */
export type EyeExposure = Omit<MotionExposureRecord, "logTime" | "sequence"> & {
  eye: Lane;
  anchorNs: bigint | null;
  pulseNs: bigint;
};

/** Host ns per controller µs, from any edge the motion thread stamped in both
 *  clocks; null when the record carries none. */
function clockOffsetNs(record: ExposureRecord): bigint | null {
  if (record.triggerNs !== null) return record.triggerNs - record.triggerUs * 1000n;
  for (const eye of [record.left, record.right]) {
    if (eye?.riseNs != null) return eye.riseNs - eye.riseUs * 1000n;
    if (eye?.fallNs != null) return eye.fallNs - eye.fallUs * 1000n;
  }
  return null;
}

function segmentsOf(eye: ExposureEye, offsetNs: bigint | null): CommandSegment[] {
  if (offsetNs === null) return [];
  return eye.segments.map(s => ({
    startNs: s.tUs * 1000n + offsetNs,
    durationNs: s.durationUs * 1000,
    p0: { ...s.p0 },
    p1: { ...s.p1 },
    p2: { ...s.p2 },
    p3: { ...s.p3 },
  }));
}

/** The per-eye halves of a motion exposure record. An eye appears when the
 *  record names its camera. */
export function eyeExposures(
  record: ExposureRecord,
  targetOf: (record: ExposureRecord) => string | null = defaultTarget,
): EyeExposure[] {
  const offsetNs = clockOffsetNs(record);
  const out: EyeExposure[] = [];
  for (const lane of ["L", "R"] as const) {
    if (!record.cameras.includes(lane)) continue;
    const eye = lane === "L" ? record.left : record.right;
    out.push({
      eye: lane,
      anchorNs: eye?.riseNs ?? record.triggerNs,
      pulseNs: usToNs(eye?.pulseUs ?? record.pulseUs),
      exposureId: record.id,
      stream: STREAM_OF[lane],
      targetId: targetOf(record),
      status: record.status,
      triggerNs: record.triggerNs,
      releaseNs: record.releaseNs,
      strobe: { riseNs: eye?.riseNs ?? null, fallNs: eye?.fallNs ?? null },
      segments: eye ? segmentsOf(eye, offsetNs) : [],
      intended: eye?.intended
        ? { angles: { ...eye.intended.angles }, volts: { ...eye.intended.volts } }
        : null,
      calibrationId: record.calibrationId,
      profile: record.profile,
      trackUpdates: eye ? [...eye.trackUpdates] : [],
    });
  }
  return out;
}

function defaultTarget(record: ExposureRecord): string | null {
  return record.visitId !== null ? String(record.visitId) : null;
}

/** JSON with every bigint as a decimal string. */
export function encodeExposureRecord(record: MotionExposureRecord): string {
  return JSON.stringify(record, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
}

/** A recorded frame, as the recorder's frame notices report it. */
export type RecordedFrame = { stream: string; seq: number; logTimeNs: bigint; tNs: bigint };

export interface ExposureJoinOptions {
  /** Recorder stream name of each eye's raw frames. */
  streams: Partial<Record<Lane, string>>;
  post(record: MotionExposureRecord): void;
  targetOf?(record: ExposureRecord): string | null;
  /** The pairing of an eye's exposures and frames moved; `detail` says how. */
  onSlip?(eye: Lane, detail: string): void;
  /** How long an exposure waits for its frame, or a frame for an anchor.
   *  Default 1 s. */
  holdNs?: bigint;
}

/** An exposure that never met a frame is written with sequence -1 and the
 *  trigger time as its log time. */
export const UNMATCHED_SEQUENCE = -1;

/** The span a frame's capture time may take for an exposure with a strobe:
 *  from the rise to one pulse width past the fall. */
export function captureWindow(e: Pick<EyeExposure, "strobe" | "pulseNs">): [bigint, bigint] | null {
  const { riseNs, fallNs } = e.strobe;
  if (riseNs === null) return null;
  const pulse = fallNs !== null && fallNs > riseNs ? fallNs - riseNs : e.pulseNs;
  return [riseNs, riseNs + 2n * pulse];
}

function inWindow(t: bigint, e: EyeExposure): boolean {
  const w = captureWindow(e);
  return w !== null && w[0] <= t && t <= w[1];
}

type Pending = { exposure: EyeExposure; ordinal: number; atNs: bigint };
type Held = { frame: RecordedFrame; atNs: bigint };

/** One eye: exposures in order meet frames in order, `seq = ordinal + offset`.
 *  Capture times anchor the offset and verify every exposure with a strobe. */
class EyeJoin {
  private readonly exposures: Pending[] = [];
  private readonly frames: Held[] = [];
  private nextOrdinal = 0;
  private offset: number | null = null;
  /** The offset before a verification failed, until a new anchor. */
  private lost: number | null = null;

  constructor(
    private readonly holdNs: bigint,
    private readonly post: (e: EyeExposure, f: RecordedFrame | null) => void,
    private readonly slip: (detail: string) => void,
  ) {}

  addExposure(exposure: EyeExposure, nowNs: bigint): void {
    this.exposures.push({ exposure, ordinal: this.nextOrdinal++, atNs: nowNs });
    this.drain(nowNs, false);
  }

  addFrame(frame: RecordedFrame, nowNs: bigint): void {
    let i = this.frames.length;
    while (i > 0 && this.frames[i - 1]!.frame.seq > frame.seq) i--;
    this.frames.splice(i, 0, { frame, atNs: nowNs });
    this.drain(nowNs, false);
  }

  flush(nowNs: bigint, all: boolean): void {
    this.drain(nowNs, true, all);
    if (all && this.lost !== null) {
      this.slip("frames stopped matching their exposures' strobes");
      this.lost = null;
    }
  }

  private expired(atNs: bigint, nowNs: bigint, all: boolean): boolean {
    return all || nowNs - atNs >= this.holdNs;
  }

  private drain(nowNs: bigint, flushing: boolean, all = false): void {
    for (;;) {
      if (this.offset === null && !this.anchor()) {
        if (!flushing) return;
        const head = this.exposures[0];
        if (head && this.expired(head.atNs, nowNs, all)) {
          this.exposures.shift();
          this.post(head.exposure, null);
          continue;
        }
        while (this.frames.length && this.expired(this.frames[0]!.atNs, nowNs, all)) this.frames.shift();
        return;
      }
      const head = this.exposures[0];
      if (!head) {
        if (flushing) while (this.frames.length && this.expired(this.frames[0]!.atNs, nowNs, all)) this.frames.shift();
        return;
      }
      const seq = head.ordinal + this.offset!;
      while (this.frames.length && this.frames[0]!.frame.seq < seq) this.frames.shift();
      const held = this.frames[0];
      const waited = flushing && this.expired(head.atNs, nowNs, all);
      if (!held) {
        if (!waited) return;
        this.exposures.shift();
        this.post(head.exposure, null);
        continue;
      }
      if (held.frame.seq > seq) {
        this.exposures.shift();
        this.post(head.exposure, null);
        continue;
      }
      if (captureWindow(head.exposure)) {
        if (inWindow(held.frame.tNs, head.exposure)) {
          this.take(head, held);
          continue;
        }
        const previous = this.offset!;
        this.offset = null;
        this.lost = previous;
        if (this.anchor() && this.offset === previous) {
          this.exposures.shift();
          this.post(head.exposure, null);
        }
        continue;
      }
      const next = this.exposures[1];
      if (next && captureWindow(next.exposure)) {
        if (inWindow(held.frame.tNs, next.exposure)) {
          this.exposures.shift();
          this.post(head.exposure, null);
          this.offset!--;
        } else this.take(head, held);
        continue;
      }
      if (!waited) return;
      this.take(head, held);
    }
  }

  private take(head: Pending, held: Held): void {
    this.exposures.splice(this.exposures.indexOf(head), 1);
    this.frames.splice(this.frames.indexOf(held), 1);
    this.post(head.exposure, held.frame);
  }

  /** The first exposure whose strobe holds exactly one frame that no other
   *  exposure's strobe holds fixes the offset. */
  private anchor(): boolean {
    for (const pending of this.exposures) {
      if (!captureWindow(pending.exposure)) continue;
      const inside = this.frames.filter(h => inWindow(h.frame.tNs, pending.exposure));
      if (inside.length !== 1) continue;
      const held = inside[0]!;
      if (this.exposures.some(o => o !== pending && inWindow(held.frame.tNs, o.exposure))) continue;
      this.offset = held.frame.seq - pending.ordinal;
      if (this.lost !== null && this.lost !== this.offset)
        this.slip(`frame counter moved by ${this.offset - this.lost} against the exposures; re-anchored at exposure ${pending.exposure.exposureId}`);
      this.lost = null;
      return true;
    }
    return false;
  }
}

/** Pairs each eye's exposures with its recorded frames by order, anchored and
 *  verified by capture time, and posts one record per eye. */
export class ExposureJoin {
  private readonly eyes = new Map<Lane, EyeJoin>();
  private readonly laneOf = new Map<string, Lane>();

  constructor(private readonly opts: ExposureJoinOptions) {
    const holdNs = opts.holdNs ?? 1_000_000_000n;
    for (const lane of ["L", "R"] as const) {
      const stream = opts.streams[lane];
      if (stream !== undefined) this.laneOf.set(stream, lane);
      this.eyes.set(lane, new EyeJoin(holdNs, (e, f) => this.post(e, f), detail => opts.onSlip?.(lane, detail)));
    }
  }

  /** Streams whose frames the join needs notices for. */
  get streams(): string[] {
    return [...this.laneOf.keys()];
  }

  /** A skipped visit never triggered, so it takes no frame. */
  addRecord(record: ExposureRecord, nowNs: bigint): void {
    const skipped = record.status === "Skipped";
    for (const exposure of eyeExposures(record, this.opts.targetOf)) {
      if (skipped || this.opts.streams[exposure.eye] === undefined) this.post(exposure, null);
      else this.eyes.get(exposure.eye)!.addExposure(exposure, nowNs);
    }
  }

  addFrame(frame: RecordedFrame, nowNs: bigint): void {
    const eye = this.laneOf.get(frame.stream);
    if (eye !== undefined) this.eyes.get(eye)!.addFrame(frame, nowNs);
  }

  /** Posts exposures that waited longer than the hold (all of them with
   *  `all`) and forgets frames that never met one. */
  flush(nowNs: bigint, all = false): void {
    for (const eye of this.eyes.values()) eye.flush(nowNs, all);
  }

  private post(exposure: EyeExposure, frame: RecordedFrame | null): void {
    const { eye: _eye, anchorNs: _anchor, pulseNs: _pulse, ...record } = exposure;
    this.opts.post({
      ...record,
      logTime: frame?.logTimeNs ?? exposure.triggerNs ?? 0n,
      sequence: frame?.seq ?? UNMATCHED_SEQUENCE,
    });
  }
}
