// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { BASELINE_LPF_HZ } from "@lib/controller-codec";
import type { VisitRig } from "./loop";
import { ROLLING_LIMITS } from "./defaults";
import { programTiming } from "./schedule";
import type { TargetDefinition } from "./targets";

export function calibratedMirrorTiming(controller: string | undefined, lpfHz: number, left: string, right: string) {
  if (controller === "19160280" && lpfHz === 120 && left === "24044020" && right === "24155467") {
    // 2026-12-15 pulsed LED midpoint test and measured reversal fits. The worst of
    // the four speed/turn-acceleration ratios (~2.87 ms) estimates ring pre-roll.
    const responseDelayUs = 5_350;
    return { triggerDelayUs: responseDelayUs, responseDelayUs, kinetics: { ringLeadUs: 3_000 } };
  }
}

export function expectedMirrorTiming(controller: string | undefined, leases: Record<Eye, { camera: { serial: string } }>) {
  return calibratedMirrorTiming(controller, BASELINE_LPF_HZ, leases.L.camera.serial, leases.R.camera.serial);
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

export type Eye = "L" | "R";
