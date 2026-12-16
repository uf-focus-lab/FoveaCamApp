// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { VisitRig } from "@modules/multi-fovea/planner/loop";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { calibratedRig, type Eye } from "@modules/multi-fovea/planner/rig";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { compileStaticTour } from "@modules/multi-fovea/planner/tour";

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
