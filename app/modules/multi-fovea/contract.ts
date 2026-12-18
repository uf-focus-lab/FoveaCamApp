// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Stat } from "@lib/orchestrator/contracts";
import type { ScanAmplitudeRange, ScanLimitRequest } from "./planner/scan-limit";
import type { RollingField } from "./planner/field";
import type { RollingScanDefaults } from "./planner/defaults";
import type { TourOrderMetric } from "./planner/order";
import type { MirrorKinetics } from "./planner/schedule";
import type { TargetDefinition } from "./planner/targets";

export const MAX_MULTI_FOVEA_TARGETS = 8;
export const MAX_EXPOSURE_OFFSET_US = 20_000;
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

export const EXPOSURE_TOLERANCE_US = 500;
export type TargetForecast = {
  plannedAtUs: number;
  generatedAtUs?: number;
  observationAgeUs: number;
  minHorizonUs: number;
  maxHorizonUs: number;
};

export type RawFoveaPreview = { pipeId: string; width: number; height: number; blackLevelPct: number };
export type FrameGain = NonNullable<import("@lib/orchestrator/protocol").FrameMeta["gain"]>;
export type VisitGain = Partial<Record<"L" | "R", FrameGain>>;

export type TargetExposure = {
  gain?: VisitGain;
  forecast?: TargetForecast;
  id: string;
  revision: number;
  run: number;
  visit: number;
  marker: number;
  scheduledTriggerUs: number;
  pulseUs: number;
  endUs: number;
  eyes: ("L" | "R")[];
  paired: boolean;
  steered?: boolean;
  wideVergence?: {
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

type ExposureIdentity = Pick<TargetExposure, "id" | "revision" | "run" | "visit" | "marker">;
export type GainObservation = ExposureIdentity & { eye: "L" | "R"; luma: number };
export type StereoObservation = ExposureIdentity & {
  match: { dx: number; dy: number; score: number } | null;
  wide?: { atUs: number; matches: Partial<Record<"L" | "R", StereoObservation["match"]>> };
};

export type MirrorLoop = {
  predictedXY?: { L: Point2d; R: Point2d }[];
  periodUs: number;
  samples: { t: number; L: Point2d; R: Point2d }[];
  exposures: { id: string; eye: "L" | "R"; startUs: number; endUs: number }[];
};

export type MirrorPath = { id: string; points: Point2d[]; exposure: [openIndex: number, closeIndex: number] };
export type MirrorPaths = Record<"L" | "R", MirrorPath[]>;

export type RollingTelemetry = {
  dynamics?: { lpf: number; mode: "baseline" | "shadow" | "inhibited"; reason: string; revision?: string };
  orderMetrics?: TourOrderMetric[];
  activeOrderMetrics?: TourOrderMetric[];
  triggerDelayUs?: number;
  calibratedTriggerDelayUs?: number;
  responseDelayUs?: number;
  kinetics?: MirrorKinetics;
  available: boolean;
  phase: "idle" | "starting" | "running" | "stopping" | "fault";
  error: string | null;
  targets: TargetDefinition[];
  revisions: Record<string, number>;
  eyeEnabledSince: Record<string, Partial<Record<"L" | "R", number>>>;
  exposures: TargetExposure[];
  passes: number;
  loopHz: number | null;
  visits: number;
  skipped: number;
  targetId: string | null;
  tracks: RollingTrackTelemetry[];
  vergence?: RollingVergenceTelemetry[];
  lastSkip: { targetId: string; reason: string } | null;
};

export function idleRolling(): RollingTelemetry {
  return { available: false, phase: "idle", error: null, targets: [], revisions: {}, eyeEnabledSince: {}, exposures: [], passes: 0, loopHz: null,
    visits: 0, skipped: 0, targetId: null, tracks: [], lastSkip: null };
}

export const multiFovea = defineContract({
  state: {
    auto_reorder: true as boolean,
    auto_select: false as boolean,
    auto_select_base_hz: DEFAULT_MULTI_FOVEA_SCAN_HZ as number,
    auto_select_stereo: true as boolean,
    exposure_offset_us: null as number | null,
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
    rollingScanDefaults: null as RollingScanDefaults | null,
    foveaGains: null as FoveaGains | null,
    rawFoveaPreview: null as Partial<Record<"L" | "R", RawFoveaPreview>> | null,
    wideControls: null as WideControls | null,
    perf: { trackMs: { mean: 0, max: 0 } as Stat },
    recording_active: false as boolean,
    recordingStreams: {} as Record<
      string,
      { frames: number; dropped: number; fps: number; bytes: number }
    >,
  },
  frames: [] as const,
  commands: {
    scanAmplitudeLimit: cmd<ScanLimitRequest, ScanAmplitudeRange | null>(),
    mirrorLoop: cmd<void, MirrorLoop | null>(),
    mirrorPaths: cmd<void, MirrorPaths>(),
    setWideControl: cmd<{ key: WideControl; value: number }, MultiFoveaResult>(),
    observeGain: cmd<GainObservation, MultiFoveaResult>(),
    observeStereo: cmd<StereoObservation, MultiFoveaResult>(),
    startRolling: cmd<{ targets: TargetDefinition[] }, MultiFoveaResult>(),
    updateRolling: cmd<{ targets: TargetDefinition[] }, MultiFoveaResult>(),
    setExposureOffset: cmd<{ offsetUs: number | null }, MultiFoveaResult>(),
    setOrderMetrics: cmd<{ metrics: readonly TourOrderMetric[] | null }, MultiFoveaResult>(),
    steerRolling: cmd<SteeringInput, MultiFoveaResult>(),
    observeFixedStripAxis: cmd<FixedStripAxisInput, MultiFoveaResult>(),
    reseedRolling: cmd<{ id: string }, MultiFoveaResult>(),
    stopRolling: cmd<void, MultiFoveaResult>(),
    startRecording: cmd<{ path: string }, boolean>(),
    stopRecording: cmd(),
  },
});

export type MultiFoveaContract = typeof multiFovea;
