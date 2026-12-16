// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { boundaryJet, connectToJet } from "./hermite";
import { scanAngles } from "@modules/mirror-link/scan";
import { scanAt, transferProgress, withInitialVelocity, type AngularHandoff, type AngularTrajectory, type LocalScan } from "./trajectory";
import type { VisitRig } from "./loop";
import type { Target } from "./targets";

const shortObjectTravelVolts = 12;

export function shortObjectSettle(rig: VisitRig, target: Target, entryUs: number, incoming?: AngularHandoff) {
  if (!rig.shortObjectSettleUs || !incoming || entryUs > rig.entryUs || target.program.kind !== "object" ||
      target.location.kind !== "fixed" || rig.triggerDelayUs !== rig.responseDelayUs) return;
  const { baselineMm, shiftRad, A2V } = rig.motion;
  const aim = rig.steering?.(target) ?? target.location.angle;
  const distanceMm = target.autoVergence && rig.vergenceDistance
    ? rig.vergenceDistance(target, Math.abs(aim.x)) : target.distanceMm;
  const { l, r } = scanAngles(aim, { x: 0, y: 0 }, baselineMm, distanceMm ?? Infinity, shiftRad);
  const fits = (eye: "L" | "R", from: typeof aim, to: typeof aim) => {
    const a = A2V[eye](from), b = A2V[eye](to);
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= shortObjectTravelVolts;
  };
  if ((target.eyes === "R" || fits("L", incoming.position.left, l)) &&
      (target.eyes === "L" || fits("R", incoming.position.right, r))) return rig.shortObjectSettleUs;
}

export function objectTiming(exposureUs: number, offsetUs: number, settleUs: number) {
  return { leadUs: settleUs + Math.max(0, -offsetUs), throughUs: exposureUs + Math.max(0, offsetUs) };
}

export function planObject(o: LocalScan): AngularTrajectory {
  const { durationUs, exposure } = o;
  const { entryUs, exitUs } = o.model;
  const last = durationUs - exitUs;
  const follow = (t: number) => scanAt(o, t);
  const knots = new Set([0, entryUs, last, durationUs]);
  const progress = o.model.transferRampUs === undefined ? undefined : transferProgress(entryUs, o.model.transferRampUs, knots);
  const enter = connectToJet(boundaryJet(follow, entryUs, last), entryUs, o.initial.position, progress);
  const leave = connectToJet(boundaryJet(follow, last, entryUs), exitUs);
  return withInitialVelocity(o, {
    durationUs, exposure, transferUs: entryUs, knots,
    anglesAt: t => t < entryUs ? enter(t / entryUs)
      : t > last ? leave((durationUs - t) / exitUs) : follow(t),
  });
}
