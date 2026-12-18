// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Bounded, MirrorRecord, Visit } from "core/Motion";
import type { Axis, Spot } from "./analysis";
import type { RigIdentity } from "./contract";
import type { PathSample, Pt } from "./procedure";
import type { LiveEye, Segment, VoltagePair } from "./study";
import type { DynamicsRaster } from "./types";

/** What one triggered frame shows, independent of the visit it belongs to. */
export type FrameAnalysis = {
  spots: Spot[];
  brightest: number;
  brightestAt: Pt | null;
  /** Lit-pixel centroid and covariance, or why there is none. */
  spread: { x: number; y: number; sxx: number; syy: number; sxy: number } | null;
  spreadInvalid?: string;
};

/** One eye's side of an exposure: strobe edges and the commanded and
 *  intended paths, controller µs. Segments in d units, mirror in volts. */
export type ExposureSide = { riseUs: number; fallUs: number; segments: Segment[]; mirror: PathSample[] };

export type Exposure<R> = {
  exposureId: number; role: R; side: ExposureSide; analysis: FrameAnalysis;
  /** The frame at sensor depth, while the camera still holds it. */
  raster(): DynamicsRaster | null;
};

export type Plan<R> = { visits: Visit[]; roles: Map<number, R> };
export type EyeTiming = { readoutUs: number; minPulseUs: number; maxPulseUs: number };

export type WideFind = { spot: (Pt & { peak: number }) | null; rejection: "none" | "multiple" | null;
  raster: DynamicsRaster | null; message: string };

/** The hardware the procedure measures: the leased cameras, the motion
 *  lease in identity volts, and the controller's records. */
export interface Rig {
  readonly identity: RigIdentity;
  readonly stored: Record<LiveEye, MirrorRecord | null>;
  readonly dPerVolt: number;
  readonly voltageLimit: number;
  /** Stereo baseline the LED search spaces its disparity steps by. */
  readonly baselineMm: number;
  readonly size: Record<LiveEye | "C", { width: number; height: number; max: number }>;
  /** Steering gain of one drive axis, rad/V, when the rig has a steering calibration. */
  steeringGain(eye: LiveEye, axis: Axis): Bounded | undefined;
  /** Image direction of a +x and a +y drive step at `pose`, when the steering calibration predicts one. */
  expectedSteps(eye: LiveEye, pose: Pt): { x: Pt; y: Pt } | null;
  /** Host time phase anchors refer to. */
  nowNs(): bigint;
  /** Auto alignment only. */
  locateWide(signal: AbortSignal): Promise<WideFind>;
  aimPose(wide: Pt, distanceMm: number | null): VoltagePair;
  refineAim(eye: LiveEye, held: Pt, spot: Pt): Pt;
  /** Holds the mirrors at `pose` once the planner has them there. */
  hold(pose: VoltagePair, signal: AbortSignal): Promise<void>;
  /** The newest free-running fovea frame since the last call, or nothing. */
  preview(eye: LiveEye): DynamicsRaster | undefined;
  resetPreview(): void;
  /** Switches the foveas to triggered exposures. */
  arm(signal: AbortSignal): Promise<Record<LiveEye, EyeTiming>>;
  /** Flies the visits on repeat and hands over each exposure with a matched
   *  frame until `done`; false when `limitMs` passes first. Throws on a
   *  refused list or a drive fault. */
  expose<R extends { eye: LiveEye }>(plan: Plan<R>, take: (exposure: Exposure<R>) => void, done: () => boolean,
                                     signal: AbortSignal, limitMs: number,
                                     observe?: (eye: LiveEye, raster: DynamicsRaster, analysis: FrameAnalysis) => void): Promise<boolean>;
  /** Plans with these records for this lease; null plans without a mirror model. */
  useMirror(records: [MirrorRecord, MirrorRecord] | null): void;
  /** Throws unless the controller grants the baseline profile. */
  checkProfile(): void;
  /** Halts, steers to neutral, restores the cameras and releases every lease. */
  close(): Promise<void>;
}

export const NOT_BASELINE = "The controller did not grant the baseline profile";
