// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The tour as the motion planner receives it: one visit per enabled target, in
// tour order. The planner owns every trajectory, settle and transfer.

import type { Point2d } from "core/Geometry";
import type { CameraName, Shape, Visit } from "core/Motion";
import { normalizeScanPhase } from "@modules/mirror-link/scan";
import { scanWindowUs, scheduledProfile } from "./scan";
import type { Target, TargetDefinition } from "./targets";

export type Eye = "L" | "R";
const DEG = Math.PI / 180;

/** What a visit aims at: a fixed or steered direction, or a track the
 *  session keeps current. */
export type VisitAim =
  | { kind: "angles"; angle: Point2d; distanceMm: number | null }
  | { kind: "track"; trackId: number };

export type VisitContext = {
  /** Camera spacing between one shutter close and the next trigger, per eye. */
  readoutUs: Record<Eye, number>;
  /** Host ns the scan phases count from. */
  originNs: bigint;
  aim(target: Target): VisitAim | undefined;
  /** A measured strip axis that replaces the profile's, in degrees. */
  stripAxisDeg?(target: Target): number | undefined;
};

function eyesOf(target: TargetDefinition): Eye[] {
  return target.eyes === "stereo" ? ["L", "R"] : [target.eyes];
}

/** The scan shape of a program, and how long its exposure stays open. */
export function visitShape(program: TargetDefinition["program"], stripAxisDeg?: number):
  { shape?: Shape; dwellUs: number } {
  if (program.kind === "object") return { dwellUs: program.exposureUs };
  const profile = scheduledProfile(program);
  const { periodUs, pulseUs } = scanWindowUs(profile);
  const ampRad = profile.scan_amp * DEG;
  if (program.kind === "ring") {
    return {
      shape: { kind: "ring", periodUs, ampRad, ratio: profile.scan_ratio, axisRad: profile.scan_axis_deg * DEG,
        invert: profile.scan_invert },
      dwellUs: pulseUs,
    };
  }
  // The strip lies along the axis; the sweep crosses it.
  const axisDeg = (stripAxisDeg ?? profile.scan_axis_deg) + (profile.scan_invert ? 270 : 90);
  return { shape: { kind: "line", ampRad, sweepUs: periodUs, axisRad: axisDeg * DEG }, dwellUs: pulseUs };
}

/** Time one visit holds its mirror, without the transfer to it. */
export function serviceUs(target: TargetDefinition, readoutUs = 0): number {
  try {
    return readoutUs + visitShape(target.program).dwellUs;
  } catch {
    // The editor may hold a temporarily invalid window.
    return 0;
  }
}

/** Tour order: the roster order, or nearest neighbour from the first target. */
export function tourOrder<T extends { id: string }>(targets: readonly T[], aims: ReadonlyMap<string, Point2d | undefined>,
                                                    reorder: boolean): T[] {
  if (!reorder || targets.length < 3) return [...targets];
  const left = [...targets];
  const order = [left.shift()!];
  while (left.length) {
    const from = aims.get(order.at(-1)!.id);
    let best = 0;
    if (from) {
      let distance = Infinity;
      left.forEach((target, i) => {
        const to = aims.get(target.id);
        const d = to ? Math.hypot(to.x - from.x, to.y - from.y) : Infinity;
        if (d < distance) { distance = d; best = i; }
      });
    }
    order.push(...left.splice(best, 1));
  }
  return order;
}

/** One visit for a target, or undefined while its aim is unknown. */
export function targetVisit(target: Target, id: number, ctx: VisitContext): Visit | undefined {
  const aim = ctx.aim(target);
  if (!aim) return;
  const eyes = eyesOf(target);
  const { shape, dwellUs } = visitShape(target.program, ctx.stripAxisDeg?.(target));
  const visit: Visit = {
    id,
    eye: eyes.length === 2 ? "both" : eyes[0],
    target: aim.kind === "track" ? { track: aim.trackId }
      : { angles: { ...aim.angle }, ...(aim.distanceMm !== null && { distanceMm: aim.distanceMm }) },
    // Each camera needs its readout gap between shutters.
    settleUs: Math.max(...eyes.map(eye => ctx.readoutUs[eye])),
    dwellUs,
    cameras: eyes as CameraName[],
  };
  if (shape) {
    visit.shape = shape;
    if (target.program.kind !== "object") {
      const { periodUs } = scanWindowUs(scheduledProfile(target.program));
      const phase = normalizeScanPhase(target.program.profile.scan_phase) / (2 * Math.PI);
      visit.phaseAnchorNs = ctx.originNs + BigInt(Math.round(phase * periodUs * 1000));
    }
  }
  return visit;
}
