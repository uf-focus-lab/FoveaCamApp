// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { canonicalize, isRecordId, stableHash } from "./calibration-records.js";

/** The driver filter setting every mirror-dynamics profile is measured at. */
export const BASELINE_LPF_HZ = 120;

type Side = "L" | "R";
type Pair<T> = Readonly<Record<Side, T>>;
type Bounds = readonly [number, number];

export type MirrorAxisModel = Readonly<{
  resonanceHz: number;
  q: number;
  resonanceBoundsHz: Bounds;
  qBounds: Bounds;
  /** Additional delay beyond the modeled filter and mechanical response. */
  delayUs: number;
  timingUncertaintyUs: number;
  residualRad: number;
}>;

export type MirrorInstallation = Readonly<{
  installationId: string;
  boardRevision: string;
  controllerSerial: string;
  hardware: Pair<Readonly<{ mirrorId: string; driverId: string }>>;
}>;

export type MirrorDynamicsBinding = MirrorInstallation & {
  readonly revision: string;
};

type EyeRecord = Readonly<{
  side: Side;
  cameraSerial: string;
  sourceHash: string;
  fittedAtMs: number;
  expiresAtMs: number;
  x: MirrorAxisModel;
  y: MirrorAxisModel;
}>;

export type MirrorDynamicsProfile = Readonly<{
  schema: "mirror-dynamics/120/v1";
  source: "physical";
  installation: MirrorInstallation;
  /** Hash of the volts-to-angle fits it was measured on. */
  staticHash: string;
  firmware: string;
  bias: number;
  lpf: 120;
  eyes: Pair<EyeRecord>;
  limits: Readonly<{
    voltageLimit: number;
    maxSlewVoltsPerMs: number;
    maxTimingErrorUs: number;
    maxErrorRad: number;
    maxMechanicalTiltRad: number;
    settlingUs: number;
  }>;
  validation: Readonly<{
    holdoutHash: string;
    reportHash: string;
    maxErrorRad: number;
    maxTimingErrorUs: number;
    stopVerified: true;
    pairVerified: true;
  }>;
}>;

export type MirrorDynamicsRig = Readonly<{
  controllerSerial?: string;
  cameraSerials: Pair<string>;
  staticHash: string;
  firmware: string;
  bias: number;
  dv: number;
  lpf: number;
}>;

export type MirrorDynamicsDecision =
  | Readonly<{ mode: "baseline" | "inhibited"; lpf: 120; reason: string }>
  | Readonly<{
      mode: "qualified";
      lpf: 120;
      reason: string;
      revision: string;
      expiresAtMs: number;
      eyes: MirrorDynamicsProfile["eyes"];
      limits: MirrorDynamicsProfile["limits"];
      profile: MirrorDynamicsProfile;
    }>;

export const MIRROR_DYNAMICS_STORE = "mirror-dynamics";
export const mirrorProfileId = (profile: MirrorDynamicsProfile) => stableHash(canonicalize(profile));

const label = (s: string) => typeof s === "string" && s.trim().length > 0;
const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const positive = (v: number) => Number.isFinite(v) && v > 0;
const within = (v: number, max: number) => Number.isFinite(v) && v >= 0 && v <= max;
const bounded = (v: number, range: Bounds) => Array.isArray(range) && range.length === 2 &&
  positive(range[0]) && positive(range[1]) && positive(v) && range[0] <= v && v <= range[1];

function validAxis(axis: MirrorAxisModel, limits: MirrorDynamicsProfile["limits"]) {
  return axis && bounded(axis.resonanceHz, axis.resonanceBoundsHz) && bounded(axis.q, axis.qBounds) &&
    Number.isFinite(axis.delayUs) && within(axis.timingUncertaintyUs, limits.maxTimingErrorUs) &&
    within(axis.residualRad, limits.maxErrorRad);
}

function matchingInstallation(binding: MirrorDynamicsBinding, profile: MirrorDynamicsProfile, rig: MirrorDynamicsRig) {
  const expected = profile.installation;
  if (!expected || !label(rig.controllerSerial ?? "") || rig.controllerSerial !== binding.controllerSerial ||
      binding.controllerSerial !== expected.controllerSerial || !label(binding.installationId) ||
      binding.installationId !== expected.installationId || !label(binding.boardRevision) ||
      binding.boardRevision !== expected.boardRevision) return false;
  for (const side of ["L", "R"] as const) {
    const device = binding.hardware?.[side], recorded = expected.hardware?.[side];
    if (!device || !recorded || !label(device.mirrorId) || !label(device.driverId) ||
        device.mirrorId !== recorded.mirrorId || device.driverId !== recorded.driverId) return false;
  }
  return binding.hardware.L.mirrorId !== binding.hardware.R.mirrorId &&
    binding.hardware.L.driverId !== binding.hardware.R.driverId;
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function mirrorBaseline(reason: string): MirrorDynamicsDecision {
  return { mode: "baseline", lpf: BASELINE_LPF_HZ, reason };
}

/** Qualification allows offline prediction only. Output authorization belongs to the controller. */
export async function resolveMirrorDynamics(
  rig: MirrorDynamicsRig, binding: MirrorDynamicsBinding | null, record: MirrorDynamicsProfile | null, nowMs: number,
): Promise<MirrorDynamicsDecision> {
  const envelope = Math.min(rig.dv, 2 * rig.bias, 2 * (200 - rig.bias));
  if (rig.lpf !== BASELINE_LPF_HZ || !positive(rig.bias) || !positive(rig.dv) || !positive(envelope))
    return { mode: "inhibited", lpf: BASELINE_LPF_HZ, reason: "Unverified 120 Hz controller configuration" };
  if (!binding || !record) return mirrorBaseline("No paired mirror calibration");
  const revision = binding.revision;
  if (record.schema !== "mirror-dynamics/120/v1" || record.source !== "physical" || record.lpf !== BASELINE_LPF_HZ ||
      !matchingInstallation(binding, record, rig) || record.firmware !== rig.firmware || !label(rig.firmware) ||
      record.bias !== rig.bias || !isRecordId(rig.staticHash) || rig.staticHash !== record.staticHash)
    return mirrorBaseline("Mirror assembly or calibration mismatch");

  const { limits, validation, eyes } = record;
  if (!limits || !positive(limits.voltageLimit) || !positive(limits.maxSlewVoltsPerMs) ||
      !positive(limits.maxMechanicalTiltRad) || !positive(limits.settlingUs) ||
      !positive(limits.maxErrorRad) || !positive(limits.maxTimingErrorUs) ||
      limits.voltageLimit > envelope || limits.maxSlewVoltsPerMs > 8)
    return mirrorBaseline("Unverified mirror operating limits");
  if (!validation || validation.stopVerified !== true || validation.pairVerified !== true ||
      !hash(validation.holdoutHash) || !hash(validation.reportHash) ||
      !within(validation.maxErrorRad, limits.maxErrorRad) ||
      !within(validation.maxTimingErrorUs, limits.maxTimingErrorUs))
    return mirrorBaseline("Mirror pair validation incomplete");

  for (const side of ["L", "R"] as const) {
    const eye = eyes?.[side];
    if (!eye || eye.side !== side || !label(eye.cameraSerial) || eye.cameraSerial !== rig.cameraSerials[side] ||
        rig.cameraSerials.L === rig.cameraSerials.R || !hash(eye.sourceHash) || eye.sourceHash === validation.holdoutHash ||
        !validAxis(eye.x, limits) || !validAxis(eye.y, limits))
      return mirrorBaseline(`${side} mirror calibration incomplete or mismatched`);
    if (!Number.isSafeInteger(eye.fittedAtMs) || !Number.isSafeInteger(eye.expiresAtMs) ||
        !(0 < eye.fittedAtMs && eye.fittedAtMs <= nowMs && nowMs < eye.expiresAtMs))
      return mirrorBaseline(`${side} mirror calibration outside validity period`);
  }

  // Pin the entire pair, including both eye datasets and the joint holdout evidence.
  const profile = freeze(structuredClone(record));
  if (typeof revision !== "string" || !isRecordId(revision) || await mirrorProfileId(profile) !== revision)
    return mirrorBaseline("Mirror profile revision mismatch");
  return Object.freeze({
    mode: "qualified", lpf: BASELINE_LPF_HZ, reason: "Paired 120 Hz shadow model", revision, profile,
    eyes: profile.eyes, limits: profile.limits,
    expiresAtMs: Math.min(profile.eyes.L.expiresAtMs, profile.eyes.R.expiresAtMs),
  });
}
