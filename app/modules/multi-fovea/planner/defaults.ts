// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import { defaultZigzagAmplitude, maximumScanAmplitude } from "@modules/mirror-link/amplitude";
import { MAX_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_TARGETS } from "../contract";
import type { RollingField } from "./field";
import { DEFAULT_VISIT_SCAN } from "./scan";
import type { TargetDefinition } from "./targets";

export const MAX_TRACK_AGE_US = 1_000_000;

export const ROLLING_LIMITS = {
  maxTargets: MAX_MULTI_FOVEA_TARGETS, minHz: 5, maxHz: MAX_MULTI_FOVEA_SCAN_HZ,
  minRoi: 16, maxRoi: 512, maxSpeedRadS: 0.5, maxAgeUs: MAX_TRACK_AGE_US,
  maxOffsetMrad: 4, maxAmplitude: 10, minExposureUs: 2_000, maxExposureUs: 10_000,
} as const;

type ProgramKind = TargetDefinition["program"]["kind"];

export const PROGRAM_LABEL: Record<ProgramKind, string> = { object: "Object", ring: "1D ring", strip: "2D strip" };

/** Half-extent of a new scan, in degrees: its full sweep spans 80 % of the
 *  smaller vertical field of the foveas. */
export function defaultScanAmp(field?: Pick<RollingField, "foveaFov"> | null): number {
  const fovs = Object.values(field?.foveaFov ?? {}).map(fov => fov.y);
  const amp = fovs.length ? defaultZigzagAmplitude(Math.min(...fovs)) : null;
  return amp === null ? DEFAULT_VISIT_SCAN.scan_amp : Math.round(amp * 100) / 100;
}

/** Largest half-extent a scan offers, in degrees: twice the larger vertical field. */
export function maxScanAmp(field?: Pick<RollingField, "foveaFov"> | null): number {
  const { L, R } = field?.foveaFov ?? {};
  return (L && R && maximumScanAmplitude(L.y, R.y)) || ROLLING_LIMITS.maxAmplitude;
}

export function defaultProgram(kind: ProgramKind, field?: RollingField | null): Pick<TargetDefinition, "label" | "program"> {
  const label = PROGRAM_LABEL[kind];
  if (kind === "object") return { label, program: { kind, exposureUs: 2_000 } };
  const profile = { ...structuredClone(DEFAULT_VISIT_SCAN), scan_amp: defaultScanAmp(field) };
  return { label, program: kind === "ring" ? { kind, profile }
    : { kind, profile: { ...profile, scan_mode: "linear" }, autoAxis: true } };
}

/** Gives `target` the default program of `kind`, keeping a label the operator chose. */
export function changeProgram(target: TargetDefinition, kind: ProgramKind, field?: RollingField | null) {
  const { label, program } = defaultProgram(kind, field);
  if (Object.values(PROGRAM_LABEL).includes(target.label)) target.label = label;
  target.program = program;
}

/** A stereo object at `angle`, by default the centre of the wide view. */
export function defaultTarget(angle: Point2d = { x: 0, y: 0 }): TargetDefinition {
  return { id: crypto.randomUUID(), enabled: true, eyes: "stereo", distanceMm: null,
    location: { kind: "fixed", angle }, ...defaultProgram("object") };
}
