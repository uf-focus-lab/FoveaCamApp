// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The recording shape the viewer consumes, whichever reader produced it.

/** Session metadata key naming the recording format. Absent on legacy files. */
export const RECORDING_FORMAT_KEY = "formatVersion";
/** Recordings that carry one exposure record per frame. */
export const RECORDING_FORMAT_VERSION = "4";

export interface FoveaChannel {
  id: number;
  topic: string;
  messageEncoding: string;
  metadata: Record<string, string>;
}

export type Vec2 = { x: number; y: number };
export type FoveaEye = "left" | "right";

/** A raw camera frame placed on a target track. A stereo pair becomes
 *  available at the later eye's log time. */
export type TrackFrame = { logTime: bigint; sequence: number; availableAt: bigint; stereo: boolean };

export type TrackInterval = { startNs: bigint; endNs: bigint; disabled?: boolean };

/** One eye of one target, presented as its own channel over a raw camera channel. */
export type TargetTrack = {
  channel: FoveaChannel;
  raw: FoveaChannel;
  frames: TrackFrame[];
  /** Target lifetime; absent when frame coverage is the only evidence. */
  intervals?: TrackInterval[];
};

/** Commanded mirror path over one segment: cubic Bézier control points in DAC
 *  units, timed on the host clock. */
export type CommandSegment = {
  startNs: bigint;
  durationNs: number;
  p0: Vec2;
  p1: Vec2;
  p2: Vec2;
  p3: Vec2;
};

/** What is known about the exposure behind one recorded frame. Fields a
 *  recording does not carry are null or empty. */
export type FrameExposure = {
  stream: FoveaEye;
  logTime: bigint;
  sequence: number;
  targetId: string | null;
  stereo: boolean;
  status: string;
  triggerNs: bigint | null;
  releaseNs: bigint | null;
  strobe: { riseNs: bigint | null; fallNs: bigint | null } | null;
  segments: CommandSegment[];
  intended: { angles: Vec2; volts: Vec2 } | null;
  calibrationId: string | null;
  profile: string | null;
  trackUpdates: number[];
};

export type MotionRecord = {
  tracks: TargetTrack[];
  exposures: FrameExposure[];
};

/** One exposure record per frame, as written by format-4 recordings. Both eyes
 *  of a stereo exposure share `exposureId`. */
export type MotionExposureRecord = {
  exposureId: number;
  stream: FoveaEye;
  logTime: bigint;
  sequence: number;
  targetId: string | null;
  status: string;
  triggerNs: bigint | null;
  releaseNs: bigint | null;
  strobe: { riseNs: bigint | null; fallNs: bigint | null };
  segments: CommandSegment[];
  intended: { angles: Vec2; volts: Vec2 } | null;
  calibrationId: string;
  profile: string;
  trackUpdates: number[];
};

/** The parts of an open container a reader may consult. */
export interface RecordingContainer {
  session: Readonly<Record<string, string>> | null;
  /** Raw channels as stored. */
  channels: readonly FoveaChannel[];
  startNs: bigint;
  endNs: bigint;
  attachmentNames: readonly string[];
  /** Every attachment stored under `name`, in file order. */
  readAttachment(name: string): Promise<Uint8Array[]>;
}

export type RecordingReader = (container: RecordingContainer) => Promise<MotionRecord>;
