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

export type Lane = "L" | "R";

const STREAM_OF: Record<Lane, FoveaEye> = { L: "left", R: "right" };

/** One eye of an exposure before it meets its frame. `anchorNs` is the host
 *  time its frame's capture timestamp should land near. */
export type EyeExposure = Omit<MotionExposureRecord, "logTime" | "sequence"> & {
  eye: Lane;
  anchorNs: bigint | null;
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
  /** Largest distance between a frame's capture time and its exposure's
   *  strobe rise. Default 1 ms. */
  toleranceNs?: bigint;
  /** How long an unmatched exposure or frame waits for its partner. Default 1 s. */
  holdNs?: bigint;
}

/** An exposure that never met a frame is written with sequence -1 and the
 *  trigger time as its log time. */
export const UNMATCHED_SEQUENCE = -1;

/** Pairs exposure eyes with recorded frames by nearest capture time and posts
 *  one record per eye. */
export class ExposureJoin {
  private readonly pending: Array<{ exposure: EyeExposure; atNs: bigint }> = [];
  private readonly frames: Array<{ frame: RecordedFrame; eye: Lane; atNs: bigint }> = [];
  private readonly laneOf = new Map<string, Lane>();
  private readonly toleranceNs: bigint;
  private readonly holdNs: bigint;

  constructor(private readonly opts: ExposureJoinOptions) {
    for (const lane of ["L", "R"] as const) {
      const stream = opts.streams[lane];
      if (stream !== undefined) this.laneOf.set(stream, lane);
    }
    this.toleranceNs = opts.toleranceNs ?? 1_000_000n;
    this.holdNs = opts.holdNs ?? 1_000_000_000n;
  }

  /** Streams whose frames the join needs notices for. */
  get streams(): string[] {
    return [...this.laneOf.keys()];
  }

  addRecord(record: ExposureRecord, nowNs: bigint): void {
    for (const exposure of eyeExposures(record, this.opts.targetOf)) {
      const frame = this.takeNearest(this.frames, exposure.eye, exposure.anchorNs, f => f.frame.tNs);
      if (frame) this.post(exposure, frame.frame);
      else this.pending.push({ exposure, atNs: nowNs });
    }
  }

  addFrame(frame: RecordedFrame, nowNs: bigint): void {
    const eye = this.laneOf.get(frame.stream);
    if (eye === undefined) return;
    const match = this.takeNearest(this.pending, eye, frame.tNs, p => p.exposure.anchorNs);
    if (match) this.post(match.exposure, frame);
    else this.frames.push({ frame, eye, atNs: nowNs });
  }

  /** Posts exposures that waited longer than the hold (all of them with
   *  `all`) and forgets stale frames. */
  flush(nowNs: bigint, all = false): void {
    const expired = (atNs: bigint) => all || nowNs - atNs >= this.holdNs;
    for (let i = 0; i < this.pending.length; ) {
      const entry = this.pending[i]!;
      if (!expired(entry.atNs)) i++;
      else {
        this.pending.splice(i, 1);
        this.post(entry.exposure, null);
      }
    }
    for (let i = 0; i < this.frames.length; ) {
      if (expired(this.frames[i]!.atNs)) this.frames.splice(i, 1);
      else i++;
    }
  }

  private takeNearest<T extends { eye?: Lane; exposure?: EyeExposure }>(
    list: T[],
    eye: Lane,
    atNs: bigint | null,
    timeOf: (entry: T) => bigint | null,
  ): T | null {
    if (atNs === null) return null;
    let best = -1;
    let bestDistance = this.toleranceNs + 1n;
    list.forEach((entry, i) => {
      const entryEye = entry.eye ?? entry.exposure?.eye;
      const t = timeOf(entry);
      if (entryEye !== eye || t === null) return;
      const distance = t > atNs ? t - atNs : atNs - t;
      if (distance < bestDistance) {
        best = i;
        bestDistance = distance;
      }
    });
    return best < 0 ? null : list.splice(best, 1)[0]!;
  }

  private post(exposure: EyeExposure, frame: RecordedFrame | null): void {
    const { eye: _eye, anchorNs: _anchor, ...record } = exposure;
    this.opts.post({
      ...record,
      logTime: frame?.logTimeNs ?? exposure.triggerNs ?? 0n,
      sequence: frame?.seq ?? UNMATCHED_SEQUENCE,
    });
  }
}
