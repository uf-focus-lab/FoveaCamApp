// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { DEFAULT_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_TARGETS } from "../contract";
import { DEFAULT_VISIT_SCAN } from "./scan";
import type { TargetDefinition } from "./targets";

export const MAX_TRACK_AGE_US = 1_000_000;

export const DEFAULT_ROLLING_SCAN = { scan_amp: 0.1, scan_hz: DEFAULT_MULTI_FOVEA_SCAN_HZ } as const;

export const ROLLING_LIMITS = {
  preparationUs: 20_000, entryUs: 18_000, exitUs: 6_000, objectSettleUs: 8_000,
  maxTargets: MAX_MULTI_FOVEA_TARGETS, minHz: 5, maxHz: MAX_MULTI_FOVEA_SCAN_HZ,
  minRoi: 16, maxRoi: 512, maxSpeedRadS: 0.5, maxAgeUs: MAX_TRACK_AGE_US,
  maxOffsetMrad: 4, maxAmplitude: 10, minExposureUs: 2_000, maxExposureUs: 10_000,
} as const;

export type RollingScanDefault = {
  scan_amp: number;
  scan_hz: number;
  opticalAmplitude?: number;
  slewAmplitudeHz?: number;
  clippedSlewAmplitudeHz?: number;
};

export type RollingScanDefaults = Record<TargetDefinition["eyes"], Record<"ring" | "strip", RollingScanDefault>>;

export function scanDefaultProfile({ scan_amp, scan_hz }: RollingScanDefault = DEFAULT_ROLLING_SCAN) {
  return { scan_amp, scan_hz };
}

export function rigTargets(objectUs: 2_000 | 8_000 | 10_000 = 2_000, defaults?: RollingScanDefaults | null): TargetDefinition[] {
  const fixed = (index: number) => ({ kind: "fixed" as const, angle: { x: (index - 1) * 0.004, y: 0 } });
  const scan = (kind: "ring" | "strip", eyes: TargetDefinition["eyes"]) => ({
    ...structuredClone(DEFAULT_VISIT_SCAN), ...(kind === "strip" && { scan_mode: "linear" as const }),
    ...scanDefaultProfile(defaults?.[eyes][kind]),
  });
  return [
    { id: "A", label: "Object", enabled: true, eyes: "stereo", distanceMm: null, location: fixed(0),
      program: { kind: "object", exposureUs: objectUs } },
    { id: "B", label: "1D ring", enabled: true, eyes: "L", distanceMm: null, location: fixed(1),
      program: { kind: "ring", profile: scan("ring", "L"), autoTiming: true } },
    { id: "C", label: "2D strip", enabled: true, eyes: "R", distanceMm: null, location: fixed(2),
      program: { kind: "strip", profile: scan("strip", "R"), autoTiming: true, autoAxis: true } },
  ];
}
