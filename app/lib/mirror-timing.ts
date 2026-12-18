// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { BASELINE_LPF_HZ } from "@lib/controller-codec";

export function calibratedMirrorTiming(controller: string | undefined, lpfHz: number, left: string, right: string) {
  if (controller === "19160280" && lpfHz === 120 && left === "24044020" && right === "24155467") {
    // 2026-12-15 pulsed LED midpoint test and measured reversal fits. The worst of
    // the four speed/turn-acceleration ratios (~2.87 ms) estimates ring pre-roll.
    const responseDelayUs = 5_350;
    return { triggerDelayUs: responseDelayUs, responseDelayUs, kinetics: { ringLeadUs: 3_000 } };
  }
}

export function expectedMirrorTiming(controller: string | undefined, leases: Record<"L" | "R", { camera: { serial: string } }>) {
  return calibratedMirrorTiming(controller, BASELINE_LPF_HZ, leases.L.camera.serial, leases.R.camera.serial);
}

export function mirrorMotionLimits(timing: ReturnType<typeof calibratedMirrorTiming>) {
  return { maxSlewVoltsPerMs: timing ? 8 : 1.5, transferRampUs: timing?.kinetics.ringLeadUs };
}
