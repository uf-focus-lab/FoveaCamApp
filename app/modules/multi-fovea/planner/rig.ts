// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import type { VisitRig } from "./loop";
import { MAX_TRACK_AGE_US } from "./prediction";
import { programTiming } from "./schedule";
import { demoTargets } from "./simulation";
import { TargetRoster, type TargetDefinition } from "./targets";
import { compileStaticTour } from "./tour";
import { DEFAULT_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_TARGETS } from "../contract";

export const DEFAULT_ROLLING_SCAN = { scan_amp: 0.1, scan_hz: DEFAULT_MULTI_FOVEA_SCAN_HZ } as const;

export const ROLLING_LIMITS = {
  preparationUs: 20_000, entryUs: 18_000, exitUs: 6_000, objectSettleUs: 8_000,
  maxTargets: MAX_MULTI_FOVEA_TARGETS, minHz: 5, maxHz: MAX_MULTI_FOVEA_SCAN_HZ,
  minRoi: 16, maxRoi: 512, maxSpeedRadS: 0.5, maxAgeUs: MAX_TRACK_AGE_US,
  maxOffsetMrad: 4, maxAmplitude: 10, minExposureUs: 2_000, maxExposureUs: 10_000,
} as const;

export function calibratedMirrorTiming(controller: string | undefined, lpfHz: number, left: string, right: string) {
  if (controller === "19160280" && lpfHz === 120 && left === "24044020" && right === "24155467") {
    // 2026-12-15 pulsed LED midpoint test and measured reversal fits. The worst of
    // the four speed/turn-acceleration ratios (~2.87 ms) estimates ring pre-roll.
    const responseDelayUs = 5_350;
    return { triggerDelayUs: responseDelayUs, responseDelayUs, kinetics: { ringLeadUs: 3_000 } };
  }
}

export function minimumTrackAgeMs(program: TargetDefinition["program"],
                                 { triggerDelayUs, kinetics, responseDelayUs = 0 }:
                                   Pick<VisitRig, "triggerDelayUs" | "kinetics" | "responseDelayUs"> = {},
                                 eyes: TargetDefinition["eyes"] = "stereo") {
  const { preparationUs, objectSettleUs, entryUs } = ROLLING_LIMITS;
  const timing = programTiming(program, objectSettleUs, triggerDelayUs, entryUs, kinetics, eyes);
  const brakePrediction = program.kind === "ring" ? ROLLING_LIMITS.exitUs / 2 : 0;
  // A frame must already have arrived before upload begins.
  return Math.floor((preparationUs + timing.entryUs + timing.leadUs + timing.throughUs + brakePrediction + responseDelayUs) / 1000) + 1;
}

export function suggestedTrackAgeUs({ program, eyes }: TargetDefinition,
                                    timing: Pick<VisitRig, "triggerDelayUs" | "kinetics" | "responseDelayUs">,
                                    wideFps?: number) {
  const minimumMs = minimumTrackAgeMs(program, timing, eyes);
  const frameMs = wideFps && wideFps > 0 ? Math.ceil(1000 / wideFps) : 34;
  const phaseWaitMs = program.kind === "strip" ? Math.ceil(1000 / program.profile.scan_hz) : 0;
  return Math.min(ROLLING_LIMITS.maxAgeUs, Math.max(150_000, (minimumMs + frameMs + phaseWaitMs) * 1000));
}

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
  return demoTargets(true).map((target, index) => {
    target.location = { kind: "fixed", angle: { x: (index - 1) * 0.004, y: 0 } };
    target.distanceMm = null;
    if (target.program.kind === "object") target.program.exposureUs = objectUs;
    else {
      Object.assign(target.program.profile, scanDefaultProfile(defaults?.[target.eyes][target.program.kind]));
      target.program.autoTiming = true;
      if (target.program.kind === "strip") target.program.autoAxis = true;
    }
    return target;
  });
}

export function calibratedMotion(A2V: VisitRig["motion"]["A2V"], baselineMm: number, voltageLimit = 170,
                                 timing?: ReturnType<typeof calibratedMirrorTiming>): VisitRig["motion"] {
  // The 120 Hz Duo filter conditions the continuous command. A 50 Hz ring
  // with a 0.84° radius needs about 5 V/ms at neutral and 6–7 V/ms near the
  // edge with the measured steering calibration.
  const maxSlewVoltsPerMs = timing ? 8 : 1.5;
  const transferRampUs = timing ? 3_000 : undefined;
  return { baselineMm, shiftRad: 0, A2V, voltageLimit, maxSlewVoltsPerMs, transferRampUs,
    maxSamples: 2048, toleranceVolts: 0.003 };
}

export function calibratedRig(
  A2V: VisitRig["motion"]["A2V"],
  baselineMm: number,
  cameras: VisitRig["cameras"],
  voltageLimit?: number,
  timing?: ReturnType<typeof calibratedMirrorTiming>,
): VisitRig {
  return {
    runOriginUs: 0, preparationUs: 0, entryUs: timing ? 4_000 : ROLLING_LIMITS.entryUs, exitUs: ROLLING_LIMITS.exitUs,
    initial: { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } },
    cameras,
    motion: calibratedMotion(A2V, baselineMm, voltageLimit, timing),
    cacheFixedMotion: true,
  };
}

export function compileRigProof(
  A2V: VisitRig["motion"]["A2V"],
  baselineMm: number,
  cameras: VisitRig["cameras"],
  objectUs: 2_000 | 8_000 | 10_000 = 2_000,
) {
  const rig = calibratedRig(A2V, baselineMm, cameras);
  const roster = new TargetRoster();
  for (const target of rigTargets(objectUs)) roster.add(target);
  const tour = compileStaticTour(roster, rig);
  const peakVolts = Math.max(...tour.spec.samples.flatMap(s =>
    [s.left.x, s.left.y, s.right.x, s.right.y].map(Math.abs)));
  const peakSlew = Math.max(...tour.visits.map(v => v.motion.peakSlewVoltsPerMs));
  const { A2V: _calibration, ...limits } = rig.motion;
  return { rig, roster, tour, limits, peakVolts, peakSlew };
}

export type Eye = "L" | "R";
type Trigger = { marker: number; cycle: number; atNs: bigint; pulseUs: number; eye: Eye };

// Camera sequence is local to the stream, not a shared MCU trigger counter.
export function joinRigFrames(expected: Trigger[], frames: { atNs: bigint; eye: Eye }[], toleranceUs: number) {
  // Blackfly S TriggerWidth stamps track the trailing edge, including
  // when exposure length changes between visits on the same camera.
  const endNs = (e: Trigger) => e.atNs + BigInt(e.pulseUs) * 1000n;
  const candidates = frames.map(f => expected.filter(e =>
    e.eye === f.eye && Math.abs(Number(endNs(e) - f.atNs)) <= toleranceUs * 1000));
  const claimed = candidates.flat();
  return candidates.map(([only, ...others], i) => {
    if (!only) return { association: null, reason: "no trigger in window" };
    if (others.length || claimed.filter(e => e === only).length !== 1)
      return { association: null, reason: "ambiguous timestamp" };
    const { cycle, marker } = only;
    return { association: { cycle, marker, method: "timestamp", anchor: "trigger+requestedPulse",
      residualUs: Number(frames[i].atNs - endNs(only)) / 1000 } };
  });
}
