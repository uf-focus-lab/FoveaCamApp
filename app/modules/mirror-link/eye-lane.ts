// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// How one eye's program is flown and its exposures follow it: both hang on the eye's
// phase anchor, which the optical lock shifts. spec: docs/spec/application/mirror-link.md#actuation

import type { ScanPhase } from "core/Motion";
import type { Point2d } from "core/Geometry";
import { readoutSpacingUs, UNKNOWN_LIMITS, type TimingLimits, type TriggeredTiming } from "@lib/camera-timing";
import type { Eye } from "@lib/eyes";
import { MotionStatusError } from "@lib/motion-status";
import { usToNs } from "@lib/util/time";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { holdTriggeredCameras, type TriggeredHold } from "@orchestrator/camera-settings";
import type { MotionSession } from "@orchestrator/motion-session";
import { hostNowNs } from "@orchestrator/time-align";
import type { ScanProfile, ScanRefusal } from "./contract";
import { EXPOSE_LEAD_NS } from "@lib/trigger-sync";
import type { EyeRun } from "./eye-run";
import { appliedScan, nextSlotNs, refusalFor, scanProgram, type AppliedScan, type EyeScanPlan } from "./scan-program";

type Played = { applied: AppliedScan; anchorNs: bigint; refusal: null } | { applied: null; refusal: ScanRefusal };
type Exposed = Pick<EyeRun, "applied" | "anchorNs" | "requests" | "settledAtNs" | "replacing" | "lastOkTriggerNs">;

export function createEyeLane({ motion }: { motion(): Pick<MotionSession, "lease"> | null }) {
  /** The fovea cameras in trigger mode while a scan runs. */
  let cameras: TriggeredHold | null = null;
  /** The optical lock's shift of each eye's phase anchor (ns). */
  const offsetNs: Record<Eye, number> = { L: 0, R: 0 };
  /** Labels each phase anchor's exposures for the scan pipes. */
  let programs = 0;

  const limits = (side: Eye): TimingLimits => cameras?.limits(side) ?? UNKNOWN_LIMITS;

  /** The readout each camera needs from a close to its next open, as the
   *  motion stream holds the eye's exposures to it. */
  const readoutUs = (side: Eye): number => readoutSpacingUs(limits(side));

  function anchorFor(side: Eye, plan: EyeScanPlan, referenceNs: bigint): bigint {
    return referenceNs + BigInt(Math.round(plan.phaseUs * 1000 + offsetNs[side]));
  }

  /** The motion stream spaces the windows by the cameras' readouts as they are armed now. */
  function spaceReadouts(): void {
    motion()!.lease.setReadout({ L: readoutUs("L"), R: readoutUs("R") });
  }

  /** Stream `plan` on `side`: the planner's drawing of it, or the refusal
   *  of a path leaving the mirror's range, which leaves the running program
   *  untouched. */
  async function play(side: Eye, plan: EyeScanPlan, center: Point2d, phase: ScanPhase, accepted: ScanProfile | null, keepTurns = false): Promise<Played> {
    spaceReadouts();
    try {
      const drawn = await motion()!.lease.scan(side, scanProgram(plan, center, keepTurns), phase);
      const timing = side === "L" ? drawn.left : drawn.right;
      if (!timing) throw new Error(`the planner drew no ${side} scan`);
      return { applied: appliedScan(plan, timing, readoutUs(side)), anchorNs: drawn.phaseAnchorNs, refusal: null };
    } catch (e) {
      const error = e as { code?: unknown; message?: unknown };
      if (typeof error.code !== "string") throw e;
      if (error.code === "Superseded") throw new MotionStatusError({ kind: "cancelled" });
      return { applied: null, refusal: { ...refusalFor(error.code, plan.profile, accepted), detail: String(error.message ?? "") } };
    }
  }

  /** Replace the eye's exposures: one repeating trigger per window at its
   *  offset from the phase anchor, from the next slot that can still be met,
   *  labelled with its window (`slot`) and this anchor (`program`). They
   *  start once the eye is on the scan path, then fire through every later
   *  edit; new ones take over from the ones they replace. */
  function expose(side: Eye, eye: Exposed): void {
    const replaced = eye.requests;
    const fromNs = hostNowNs() + (replaced.length ? 0n : EXPOSE_LEAD_NS);
    const { windows, periodUs } = eye.applied;
    const periodNs = usToNs(periodUs);
    const program = ++programs;
    const opens = windows.map(w => nextSlotNs(eye.anchorNs + usToNs(w.tOffsetUs), periodNs, fromNs));
    eye.requests = windows.map((w, slot) =>
      motion()!.lease.expose({
      cameras: [side], pulseUs: w.pulseUs, atNs: opens[slot]!, everyUs: periodUs, throughTransfers: true, replaces: replaced, slot, program,
    }));
    eye.settledAtNs = opens.reduce((a, b) => (b < a ? b : a));
    eye.replacing = replaced.length > 0;
    eye.lastOkTriggerNs = 0n;
  }

  function cancel(eye: Pick<EyeRun, "requests">): void {
    for (const id of eye.requests) motion()?.lease.cancelExposure(id);
    eye.requests = [];
  }

  return {
    anchorFor, limits, readoutUs, spaceReadouts, play, expose, cancel,
    offsetNs: offsetNs as Readonly<Record<Eye, number>>,
    shift(side: Eye, byNs: number): void { offsetNs[side] += byNs; },
    unshift(): void { offsetNs.L = offsetNs.R = 0; },
    /** Holds the cameras' settings as they are, once a scan, and arms `side` for `pulseUs`. */
    arm(side: Eye, leases: CalibratedTriple["leases"], pulseUs: number): Promise<TriggeredTiming> {
      cameras ??= holdTriggeredCameras(leases);
      return cameras.arm(side, pulseUs);
    },
    /** Gives the cameras their settings back; answers what did not land. */
    async disarm(): Promise<string[]> {
      const held = cameras;
      cameras = null;
      return await held?.restore() ?? [];
    },
  };
}

export type EyeLane = ReturnType<typeof createEyeLane>;
