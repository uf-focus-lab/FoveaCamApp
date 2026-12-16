// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { sweepUs } from "@modules/mirror-link/scan";
import { boundaryJet, connectToJet } from "./hermite";
import { scanAt, transferProgress, withInitialVelocity, type AngularTrajectory, type LocalScan } from "./trajectory";

export function linearTiming(periodUs: number, openingUs: number, approachUs: number) {
  return { entryUs: Math.max(approachUs, 1 - openingUs), leadUs: 0, throughUs: periodUs };
}

export function planLinear(o: LocalScan): AngularTrajectory {
  const { durationUs, exposure, profile } = o;
  if (profile?.scan_mode !== "linear") throw new Error("Expected a linear scan profile");
  const periodUs = sweepUs(profile.scan_hz);
  const { entryUs, exitUs } = o.model;
  const last = durationUs - exitUs;
  const blendUs = Math.min(exitUs, Math.max(1, Math.floor(entryUs / 3)), Math.floor(periodUs / 8));
  const launchUs = entryUs - blendUs;
  const sweep = (t: number) => scanAt(o, t);
  const start = boundaryJet(sweep, entryUs, last);
  const knots = new Set([0, launchUs, entryUs, last, durationUs]);
  const { position } = o.initial;
  const progress = transferProgress(entryUs, o.model.transferRampUs, knots);
  const launch = connectToJet(start, -blendUs);
  const launchPose = launch(0);
  const approach = (t: number) => {
    // Overlap translation with the launch instead of stopping at its
    // starting pose. The final launch matches the linear scan's jet.
    const w = 1 - progress(t / entryUs);
    const point = launch(Math.max(0, (t - launchUs) / blendUs));
    const blend = (side: keyof typeof position) => ({
      x: point[side].x + w * (position[side].x - launchPose[side].x),
      y: point[side].y + w * (position[side].y - launchPose[side].y),
    });
    return { left: blend("left"), right: blend("right") };
  };
  const leave = connectToJet(boundaryJet(sweep, last, entryUs), exitUs);
  return withInitialVelocity(o, {
    durationUs, exposure, transferUs: entryUs, knots,
    anglesAt: t => t < entryUs ? approach(t)
      : t > last ? leave((durationUs - t) / exitUs) : sweep(t),
  });
}
