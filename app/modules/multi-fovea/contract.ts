// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { ExposureRecord } from "core/Motion";
import type { Stat } from "@lib/orchestrator/contracts";
import type { ScanResidual } from "@modules/mirror-link/residual";
import type { RollingField } from "./planner/field";
import type { TargetDefinition } from "./planner/targets";
import type { TargetRefusal } from "./planner/refusal";
import type { MirrorScope } from "./mirror-scope";

export const MAX_MULTI_FOVEA_TARGETS = 8;
export const DEFAULT_MULTI_FOVEA_SCAN_HZ = 50;
export const MAX_MULTI_FOVEA_SCAN_HZ = 200;

export type MultiFoveaResult =
  | { ok: true; monoAssignments?: Record<string, "L" | "R"> }
  | { ok: false; reason: string };

export type WideControl = "fps" | "exposureUs" | "gainDb";
export type WideControls = Record<WideControl, { min: number; max: number; value: number } | null>;
export type FoveaGains = Record<"L" | "R", { min: number; max: number; value: number }>;

export type RollingVergenceTelemetry = {
  id: string;
  status: "waiting" | "tracking" | "hold";
  distanceMm: number | null;
  reason: string | null;
};

export type RollingTrackTelemetry = {
  kernel?: "kcf" | "strip";
  id: string;
  status: "seeding" | "tracking" | "lost" | "stale" | "outside";
  bbox: Rect | null;
  angle: Point2d | null;
  ageMs: number | null;
  reason: string | null;
};

export type RawFoveaPreview = { pipeId: string; width: number; height: number };
export type FrameGain = NonNullable<import("@lib/orchestrator/protocol").FrameMeta["gain"]>;
export type VisitGain = Partial<Record<"L" | "R", FrameGain>>;

/** An interface as the plain object type telemetry carries. */
type Plain<T> = T extends object ? { [K in keyof T]: Plain<T[K]> } : T;

/** One exposure of one target, as the motion thread recorded it. The record
 *  omits its command segments and mirror samples. */
export type TargetExposure = {
  id: string;
  revision: number;
  record: Plain<ExposureRecord>;
  eyes: ("L" | "R")[];
  paired: boolean;
  steered?: boolean;
  /** Flown at a lost track's held aim: the frame does not show a fresh
   *  measurement of the target. */
  trackLost?: boolean;
  gain?: VisitGain;
  wideVergence?: {
    /** Host µs at the middle of the exposure. */
    atUs: number;
    center: Point2d;
    velocityPxPerUs?: Point2d;
    eyes: Partial<Record<"L" | "R", {
      inverseHomography: number[];
      center: Point2d;
      scale: Point2d;
      toe: number;
    }>>;
  };
};

export type SteeringInput = { id: string; revision: number; angle: Point2d | null };
export type FixedStripAxisInput = { id: string; revision: number; angleDeg: number | null };
export const STEERING_TIMEOUT_MS = 750;

type ExposureIdentity = Pick<TargetExposure, "id" | "revision"> & { exposureId: number };
export type GainObservation = ExposureIdentity & { eye: "L" | "R"; luma: number };
export type StereoObservation = ExposureIdentity & {
  match: { dx: number; dy: number; score: number } | null;
  wide?: { atUs: number; matches: Partial<Record<"L" | "R", StereoObservation["match"]>> };
};

export type MirrorPath = {
  id: string; points: Point2d[]; exposure: [openIndex: number, closeIndex: number];
  /** The shape asked for, where the flown one is smaller. */
  asked?: Point2d[];
};
export type MirrorPaths = Record<"L" | "R", MirrorPath[]>;

/** The motion thread's health, from its probe. */
export type MotionHealth = {
  profile: "baseline" | "lifted";
  lanes: ("idle" | "streaming" | "restarting" | "disabled" | "faulted")[];
  underruns: number;
  lateRetries: number;
  replans: number;
  restarts: number;
  planningMaxUs: number;
  leadUs: number;
  /** Faults the planner or controller reported this tour, by name. */
  faults: Record<string, number>;
};

export type RollingTelemetry = {
  available: boolean;
  phase: "idle" | "starting" | "running" | "stopping" | "fault";
  error: string | null;
  targets: TargetDefinition[];
  revisions: Record<string, number>;
  eyeEnabledSince: Record<string, Partial<Record<"L" | "R", number>>>;
  exposures: TargetExposure[];
  /** Exposures recorded since the tour started, and those not Ok. */
  visits: number;
  skipped: number;
  targetId: string | null;
  tracks: RollingTrackTelemetry[];
  vergence?: RollingVergenceTelemetry[];
  /** Planner refusals per target: the fault name and the controls it names. */
  faults: Record<string, TargetRefusal>;
  /** A refusal or fault not tied to one target, and its producer's detail. */
  fault: string | null;
  faultDetail?: string | null;
  /** Per target, its latest visit: what the hop to it was and what the mirror left of it. */
  hops?: Record<string, TourHop>;
  motion?: MotionHealth;
};

export type TourHop = {
  /** The gap before the window, µs, and what held it past the gap asked for. */
  jumpUs: number;
  bound?: string | null;
  /** The distortion predicted for the window over the mirror record's spread, rad. */
  strayRad: number;
  /** What the mirror left of the visit, of the worse eye; null for a visit not flown. */
  residual: ScanResidual | null;
};

export function idleRolling(): RollingTelemetry {
  return { available: false, phase: "idle", error: null, targets: [], revisions: {}, eyeEnabledSince: {}, exposures: [],
    visits: 0, skipped: 0, targetId: null, tracks: [], faults: {}, fault: null };
}

/** `rolling` as sent: an exposure the view already holds is its index there. */
type RollingWire = Partial<Omit<RollingTelemetry, "exposures">> & { exposures?: (number | TargetExposure)[] };

export function rollingPacker(): (patch: Partial<RollingTelemetry>) => RollingWire {
  let held: readonly TargetExposure[] = [];
  return patch => {
    if (!patch.exposures) return patch as RollingWire;
    const at = new Map(held.map((exposure, index) => [exposure, index]));
    held = patch.exposures;
    return { ...patch, exposures: patch.exposures.map(exposure => at.get(exposure) ?? exposure) };
  };
}

export function rollingMerger(): (previous: RollingTelemetry, wire: RollingWire) => RollingTelemetry {
  return (previous, { exposures, ...rest }) => ({
    ...previous, ...rest,
    ...(exposures && {
      exposures: exposures.map(exposure => {
        const held = typeof exposure === "number" ? previous.exposures[exposure] : exposure;
        if (!held) throw new Error("an exposure this view does not hold");
        return held;
      }),
    }),
  });
}

export const multiFovea = defineContract({
  hardware: true,
  state: {
    auto_reorder: true as boolean,
    /** The tour's jump in ms; 0 is auto. */
    tour_jump_ms: 0 as number,
    /** Auto gaps are this share of the settled one, 0–1. */
    tour_quality: 1 as number,
    auto_select: false as boolean,
    auto_select_base_hz: DEFAULT_MULTI_FOVEA_SCAN_HZ as number,
    auto_select_stereo: true as boolean,
    serials: {} as Partial<Record<"L" | "C" | "R", string>>,
    undistortPipe: null as string | null,
    record_compress: { left: false, center: false, right: false } as Record<
      "left" | "center" | "right",
      boolean
    >,
  },
  telemetry: {
    ready: false as boolean,
    size: { width: 0, height: 0 } as Size,
    rolling: idleRolling(),
    rollingRegion: null as RollingField | null,
    foveaGains: null as FoveaGains | null,
    /** Sensor pedestal of each eye, percent of full scale; digital gain keeps it. */
    foveaBlackPct: null as Partial<Record<"L" | "R", number>> | null,
    rawFoveaPreview: null as Partial<Record<"L" | "R", RawFoveaPreview>> | null,
    wideControls: null as WideControls | null,
    streamFaults: {} as StreamFaults,
    perf: { trackMs: { mean: 0, max: 0 } as Stat },
    recording_active: false as boolean,
    recordingStreams: {} as Record<
      string,
      { frames: number; dropped: number; fps: number; bytes: number }
    >,
  },
  frames: [] as const,
  streams: { rolling: { packer: rollingPacker, merger: rollingMerger } },
  commands: {
    mirrorPaths: cmd<void, MirrorPaths>(),
    mirrorScope: cmd<void, MirrorScope | null>(),
    setWideControl: cmd<{ key: WideControl; value: number }, MultiFoveaResult>(),
    observeGain: cmd<GainObservation, MultiFoveaResult>(),
    observeStereo: cmd<StereoObservation, MultiFoveaResult>(),
    startRolling: cmd<{ targets: TargetDefinition[] }, MultiFoveaResult>(),
    updateRolling: cmd<{ targets: TargetDefinition[] }, MultiFoveaResult>(),
    steerRolling: cmd<SteeringInput, MultiFoveaResult>(),
    observeFixedStripAxis: cmd<FixedStripAxisInput, MultiFoveaResult>(),
    reseedRolling: cmd<{ id: string }, MultiFoveaResult>(),
    stopRolling: cmd<void, MultiFoveaResult>(),
    startRecording: cmd<{ path: string }, boolean>(),
    stopRecording: cmd(),
  },
});

export type MultiFoveaContract = typeof multiFovea;
