// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The tour as the motion planner receives it: one visit per enabled target, in
// tour order. The planner owns every trajectory, settle and transfer.

import type { Point2d } from "core/Geometry";
import type { CameraName, Shape, Visit } from "core/Motion";
import { normalizeScanPhase } from "@modules/mirror-link/scan";
import { scanWindowUs, scheduledProfile } from "./scan";
import type { Target, TargetDefinition } from "./targets";
import type { Eye } from "@lib/eyes";
import { usToNs } from "@lib/util/time";

const DEG = Math.PI / 180;

/** What a visit aims at: a fixed or steered direction, or a track the
 *  session keeps current. */
export type VisitAim =
  | { kind: "angles"; angle: Point2d; distanceMm: number | null }
  | { kind: "track"; trackId: number };

export type VisitContext = {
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
  return { shape: stripSweep(ampRad, periodUs, axisDeg * DEG), dwellUs: pulseUs };
}

const RING_POINTS = 48;

/** The outline of a program's shape at the size asked for, rad about its centre; none for an object. */
export function shapeOutline(program: TargetDefinition["program"], stripAxisDeg?: number): Point2d[] {
  const { shape } = visitShape(program, stripAxisDeg);
  if (!shape) return [];
  const cos = Math.cos(shape.axisRad ?? 0), sin = Math.sin(shape.axisRad ?? 0);
  const at = (x: number, y: number) => ({ x: x * cos - y * sin, y: x * sin + y * cos });
  if (shape.kind !== "ring") {
    const amp = shape.kind === "line" ? shape.ampRad : shape.ampXRad;
    return [at(-amp, 0), at(amp, 0)];
  }
  return Array.from({ length: RING_POINTS + 1 }, (_, k) => {
    const phase = 2 * Math.PI * k / RING_POINTS;
    return at(shape.ampRad * Math.cos(phase), shape.ampRad * (shape.ratio ?? 1) * Math.sin(phase));
  });
}

/** The placeholder flyback of a one-row sweep; `fastest` replaces it with the
 *  planner's minimum-time turns. */
export const STRIP_FLYBACK_US = 8000;

/** One row across the strip, the intended mirror path; the visit flies it with
 *  the planner's minimum-time turns. */
function stripSweep(ampRad: number, sweepUs: number, axisRad: number): Shape {
  return { kind: "raster", rows: 1, rowUs: sweepUs, blankUs: 0, flybackUs: STRIP_FLYBACK_US, ampXRad: ampRad, ampYRad: 0, axisRad };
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

/** Longest wait for a scan's code boundary, in code periods; past it the
 *  visit is skipped that round. */
export const CODE_DEADLINE_PERIODS = 1;

/** Each eye's pulse of an object; one number while they match. */
function objectPulse(program: Extract<TargetDefinition["program"], { kind: "object" }>, eyes: Eye[]):
  number | [number, number] {
  const right = program.rightExposureUs ?? program.exposureUs;
  if (eyes.length === 1) return eyes[0] === "R" ? right : program.exposureUs;
  return right === program.exposureUs ? program.exposureUs : [program.exposureUs, right];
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
    dwellUs,
    cameras: eyes as CameraName[],
  };
  const program = target.program;
  if (program.kind === "object") {
    const pulseUs = objectPulse(program, eyes);
    visit.pulseUs = pulseUs;
    visit.dwellUs = typeof pulseUs === "number" ? pulseUs : Math.max(...pulseUs);
  } else {
    visit.shape = shape;
    if (program.kind === "strip") visit.fastest = true;
    const { periodUs, fromUs } = scanWindowUs(scheduledProfile(program));
    const phase = normalizeScanPhase(program.profile.scan_phase) / (2 * Math.PI);
    const anchorNs = ctx.originNs + usToNs(phase * periodUs);
    visit.phaseAnchorNs = anchorNs;
    visit.codePeriodUs = periodUs;
    visit.codeAnchorNs = anchorNs + BigInt(fromUs * 1000);
    visit.deadlineUs = CODE_DEADLINE_PERIODS * periodUs;
  }
  return visit;
}
