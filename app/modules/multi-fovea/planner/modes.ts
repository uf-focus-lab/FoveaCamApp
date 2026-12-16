// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { VisitRig } from "./loop";
import type { Target } from "./targets";
import type { AnglePair } from "./angular";
import type { Pos } from "@lib/controller-codec";
import { clipToField, inField, type RollingField } from "./field";
import { planLinear } from "./linear";
import { planObject } from "./object";
import { chooseRingPhaseUs, planRing } from "./ring";
import { boundaryJet } from "./hermite";
import { sweepUs } from "@modules/mirror-link/scan";
import { localTiming, type ScheduleInput, type scheduleVisit } from "./schedule";
import { moving, type AngularHandoff, type AngularState, type LocalScan } from "./trajectory";

export type PlannerModel = LocalScan["model"] & Pick<ScheduleInput, "kinetics" | "objectSettleUs" | "triggerDelayUs">;
export type ScanParameters = Pick<LocalScan, "aimAt" | "distanceMm" | "eyes"> &
  Pick<ScheduleInput, "program" | "ringJoinPhaseUs">;

export function planLocalScan(scan: LocalScan, field?: RollingField) {
  const { durationUs, exposure, model, profile } = scan;
  const { tOffsetUs, pulseUs } = exposure;
  if (![durationUs, model.entryUs, model.exitUs, scan.waveformUs, tOffsetUs, pulseUs].every(Number.isSafeInteger) ||
      model.entryUs <= 0 || model.exitUs <= 0 || scan.waveformUs < model.entryUs ||
      (profile?.scan_mode !== "ellipse" && scan.waveformUs >= durationUs - model.exitUs) || pulseUs < 1 || tOffsetUs < 0 || tOffsetUs + pulseUs > durationUs)
    throw new Error("Invalid local trajectory or exposure");
  const path = !profile ? planObject(scan) : profile.scan_mode === "linear" ? planLinear(scan) : planRing(scan);
  const { position, velocity } = scan.initial;
  const clipLeft = scan.eyes === "R" ? moving(velocity.left) : !!profile;
  const clipRight = scan.eyes === "L" ? moving(velocity.right) : !!profile;
  if (field && ((clipLeft && !inField(field, "L", position.left)) ||
      (clipRight && !inField(field, "R", position.right))))
    throw new Error("Held pose outside rolling region");
  const anglesAt = field && (clipLeft || clipRight) ? (t: number) => {
    if (t === 0) return position;
    const point = path.anglesAt(t);
    return {
      left: clipLeft ? clipToField(field, "L", point.left) : point.left,
      right: clipRight ? clipToField(field, "R", point.right) : point.right,
    };
  } : path.anglesAt;
  const closeUs = tOffsetUs + pulseUs;
  const advanceUs = scan.handoffAdvanceUs ?? 0;
  // A narrowed strip exposure may end before the full sweep is complete.
  // With calibrated response compensation, finish the commanded scan before
  // starting the transfer while its last samples still reach the shutter.
  const scanEndUs = profile?.scan_mode === "linear" ? durationUs - model.exitUs
    : profile && advanceUs ? scan.waveformUs + sweepUs(profile.scan_hz) : 0;
  const handoffUs = Math.max(closeUs - advanceUs, scanEndUs);
  let precedingUs = 0;
  for (const knot of path.knots) if (knot < handoffUs) precedingUs = Math.max(precedingUs, knot);
  const jet = boundaryJet(anglesAt, handoffUs, precedingUs, 4);
  const speed = (side: keyof AnglePair, axis: keyof Pos) => {
    const v = jet(side, axis).v * 1e6;
    if (!Number.isFinite(v)) throw new Error("Invalid angular velocity at handoff");
    return v === 0 ? 0 : v;
  };
  const handoff: AngularHandoff = { tOffsetUs: handoffUs, position: anglesAt(handoffUs), velocity: {
    left: { x: speed("left", "x"), y: speed("left", "y") }, right: { x: speed("right", "x"), y: speed("right", "y") },
  } };
  path.knots.add(tOffsetUs).add(closeUs).add(handoffUs);
  return { ...path, anglesAt, handoff };
}

export function selectRingJoin(rig: VisitRig, target: Target, previousAngles: AnglePair,
                              aimAt: (t: number) => Pos | undefined, schedule: ReturnType<typeof scheduleVisit>,
                              previousVelocity?: AnglePair) {
  const { program } = target;
  if (program.kind !== "ring" || program.autoTiming === false) return;
  const hasVelocity = previousVelocity && (moving(previousVelocity.left) || moving(previousVelocity.right));
  const { startUs: start, entryUs } = schedule;
  const center = aimAt(start + (hasVelocity ? 0 : entryUs / 2));
  if (!center) return;
  const distanceMm = target.autoVergence && rig.vergenceDistance
    ? rig.vergenceDistance(target, Math.abs(center.x)) : target.distanceMm;
  const defaultJoinUs = schedule.startUs + schedule.entryUs - schedule.waveformUs + schedule.ringOffsetUs;
  const fixedJoin = !hasVelocity ? rig.staticPass?.ringJoins.get(target.id) : undefined;
  if (fixedJoin !== undefined) return fixedJoin;
  return chooseRingPhaseUs({
    defaultJoinUs,
    centerAfterUs: hasVelocity ? aimAt(start + 1) : undefined,
    baselineMm: rig.motion.baselineMm, shiftRad: rig.motion.shiftRad,
    profile: program.profile, eyes: target.eyes, entryUs, previousAngles, previousVelocity, center, distanceMm,
  });
}

export function planTrajectory(initial: AngularState, model: PlannerModel, scan: ScanParameters) {
  const { program, aimAt, eyes, distanceMm } = scan;
  const defaultTiming = localTiming({ ...model, eyes, program });
  const hasVelocity = moving(initial.velocity.left) || moving(initial.velocity.right);
  const ringJoinPhaseUs = scan.ringJoinPhaseUs ?? (program.kind === "ring" && program.autoTiming !== false ? chooseRingPhaseUs({
    ...model, previousAngles: initial.position, previousVelocity: initial.velocity,
    defaultJoinUs: defaultTiming.entryUs - defaultTiming.preUs + defaultTiming.ringOffsetUs,
    centerAfterUs: hasVelocity ? aimAt(1) : undefined,
    center: aimAt(hasVelocity ? 0 : model.entryUs / 2), eyes, distanceMm,
    profile: program.profile,
  }) : undefined);
  const { entryUs, exitUs, durationUs, exposure, preUs, profile, ringOffsetUs } =
    ringJoinPhaseUs === undefined ? defaultTiming : localTiming({ ...model, eyes, program, ringJoinPhaseUs });
  const trajectory = planLocalScan({ initial, model: { ...model, entryUs, exitUs }, eyes, distanceMm,
    aimAt, durationUs, exposure, waveformUs: preUs, profile, ringOffsetUs });
  return { ...trajectory, ringJoinPhaseUs };
}
