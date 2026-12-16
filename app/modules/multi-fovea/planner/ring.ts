// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Pos } from "@lib/controller-codec";
import { scanAngles, SCAN_RATIO_RANGE, sweepUs } from "@modules/mirror-link/scan";
import { smoothStep, type AnglePair } from "./angular";
import { visitOffset, type VisitScan } from "./scan";
import type { TargetDefinition } from "./targets";
import { boundaryJet } from "./hermite";
import { integratedStep, moving, scanAt, transferProgress, withInitialVelocity, type AngularTrajectory, type LocalScan } from "./trajectory";

const turn = 2 * Math.PI;
const degree = Math.PI / 180;
const maxEyeSpread = 1 / 8;

function fade(error: number, low: number, high: number) {
  return 1 - smoothStep(Math.max(0, Math.min(1, (error - low) / (high - low))));
}

type RingProgram = Exclude<TargetDefinition["program"], { kind: "object" }>;
type RingKinetics = { ringLeadUs: number };

type RingGeometry = {
  profile: VisitScan;
  previousAngles: AnglePair;
  center: Pos;
  centerAfterUs?: Pos;
  distanceMm: number | null;
  baselineMm: number;
  shiftRad: number;
};

function forwardTurns(from: number, to: number) {
  const turns = to - from;
  return turns - Math.floor(turns);
}

// Use the same angular coordinates as visitOffset, before toe-in or calibration.
// Each eye describes its own held point on the fixation plane.
function ringBearing(o: RingGeometry, side: keyof AnglePair) {
  const { profile, previousAngles, distanceMm, center, baselineMm, shiftRad } = o;
  const radius = profile.scan_amp * degree;
  const ratio = Math.min(profile.scan_ratio, SCAN_RATIO_RANGE.max);
  const point = previousAngles[side];
  if (!(radius > 0 && ratio > 0 && Math.abs(point.x) < Math.PI / 2)) return;
  const sign = side === "left" ? 1 : -1;
  const x = distanceMm && distanceMm > 0 && distanceMm < Infinity
    ? Math.atan(Math.tan(point.x) - sign * baselineMm / (2 * distanceMm)) : point.x;
  const dx = x - center.x, dy = point.y - sign * shiftRad - center.y;
  const theta = profile.scan_axis_deg * degree;
  const c = Math.cos(theta), s = Math.sin(theta);
  const scale = (profile.scan_invert ? -1 : 1) / radius;
  const major = scale * (c * dx + s * dy);
  const minor = scale * (c * dy - s * dx) / ratio;
  const radial = Math.hypot(major, minor);
  if (!(radial > 0.5 && Number.isFinite(radial))) return;
  return { radial, weight: fade(1 - radial, 0.125, 0.5), phase: Math.atan2(minor, major) / turn };
}

function ringSpeed(o: RingGeometry, side: keyof AnglePair, phase: number, speed: Pos, periodUs: number) {
  // Differentiate the vergence-adjusted tangent in the eye's angular frame.
  const step = 1e-6;
  const point = (phase: number, center = o.center) => {
    const pair = scanAngles(center, visitOffset(o.profile, phase), o.baselineMm, o.distanceMm ?? Infinity, o.shiftRad);
    return side === "left" ? pair.l : pair.r;
  };
  const before = point(phase - step), after = point(phase + step);
  const dx = (after.x - before.x) / (2 * step * periodUs / 1e6);
  const dy = (after.y - before.y) / (2 * step * periodUs / 1e6);
  const a = point(phase), b = point(phase, o.centerAfterUs);
  const vx = speed.x - 1e6 * (b.x - a.x), vy = speed.y - 1e6 * (b.y - a.y);
  const rate = (dx * vx + dy * vy) / (dx ** 2 + dy ** 2);
  const normal = Math.hypot(vx - rate * dx, vy - rate * dy) / Math.hypot(dx, dy);
  return Math.max(0, rate) * fade(normal, 0.08, 0.5) * fade(rate, 1.25, 2);
}

function distributedTurnWeight(radial: number) {
  // Keep the broader turn near the orbit. Its share falls with the square
  // of the starting radius so distant approaches cannot swing far sideways.
  return Math.min(1, (3 / radial) ** 2);
}

function preferredArcUs(entryUs: number, periodUs: number, radial: number) {
  const compact = Math.min(entryUs / 2, periodUs / 6);
  const distributed = Math.min(entryUs / 2, periodUs / 4, Math.max(compact, 0.27 * entryUs));
  return compact + distributedTurnWeight(radial) * (distributed - compact);
}

function approach(o: RingGeometry, side: keyof AnglePair, entryUs: number, periodUs: number, speed?: Pos) {
  const bearing = ringBearing(o, side);
  if (!bearing) return;
  const { radial, phase } = bearing;
  const follow = fade(Math.abs(radial - 1), 0.08, 0.5);
  const rate = speed && moving(speed) && follow ? follow * ringSpeed(o, side, phase, speed, periodUs) : 0;
  const preferred = preferredArcUs(entryUs, periodUs, radial);
  const arc = preferred + follow * (entryUs / 2 - preferred);
  return { ...bearing, rate, arc, advance: arc + rate * entryUs / 2 };
}

function exteriorAdvance(arc: number, entryUs: number, radial: number) {
  const fraction = arc / entryUs;
  const compact = compactAdvance(arc, entryUs);
  if (fraction >= 0.5) return compact;
  const power = 3 / fraction - 2;
  const weight = distributedTurnWeight(radial);
  return (u: number) => {
    const rest = 1 - u;
    // Match full orbit speed with zero phase acceleration and jerk at u=1.
    const distributed = entryUs * u ** power * (fraction + (1 - fraction) * rest * (2 + power * rest / 2));
    const bounded = compact(u);
    return bounded + weight * (distributed - bounded);
  };
}

function compactAdvance(arc: number, entryUs: number) {
  const ramp = Math.min(2 * arc, entryUs);
  return (u: number) => {
    const phase = Math.max(0, 1 - (1 - u) * entryUs / ramp);
    return ramp * integratedStep(phase) + (arc - ramp / 2) * smoothStep(phase);
  };
}

export function chooseRingPhaseUs(o: RingGeometry & {
  eyes: "L" | "R" | "stereo";
  entryUs: number;
  previousVelocity?: AnglePair;
  defaultJoinUs?: number;
}) {
  const periodUs = sweepUs(o.profile.scan_hz);
  if (o.profile.scan_mode !== "ellipse" || !(periodUs > 0 && Number.isSafeInteger(periodUs))) return;
  const eye = (side: keyof AnglePair) => approach(o, side, o.entryUs, periodUs, o.previousVelocity?.[side]);
  const left = o.eyes !== "R" ? eye("left") : undefined;
  const right = o.eyes !== "L" ? eye("right") : undefined;
  const anchor = left ?? right;
  if (!anchor) return;
  let join = anchor.phase + anchor.advance / periodUs;
  if (left && right) {
    const delta = forwardTurns(join, right.phase + right.advance / periodUs + 0.5) - 0.5;
    const preferRight = delta > 0 ? fade(delta, maxEyeSpread, 0.375) : 0;
    const total = left.weight + right.weight - left.weight * right.weight;
    if (total > 0) join += delta * right.weight * (1 - left.weight * (1 - preferRight)) / total;
  }
  const weight = Math.max(left?.weight ?? 0, right?.weight ?? 0);
  const fallback = (o.defaultJoinUs ?? 0) / periodUs;
  if (weight < 1) join = fallback + weight * (forwardTurns(fallback, join + 0.5) - 0.5);
  return Math.round(forwardTurns(0, join) * periodUs) % periodUs;
}

export function ringMargin(program: RingProgram, triggerDelayUs = 0, kinetics?: RingKinetics) {
  const periodUs = sweepUs(program.profile.scan_hz);
  const fallback = Math.min(Math.floor(periodUs / 2), Math.max(8000, triggerDelayUs));
  const margin = !program.autoTiming && program.ringMarginUs !== undefined ? program.ringMarginUs
    : program.autoTiming && kinetics ? kinetics.ringLeadUs : fallback;
  return Math.min(margin, periodUs);
}

export function ringTiming(program: RingProgram, triggerDelayUs = 0, kinetics?: RingKinetics) {
  const periodUs = sweepUs(program.profile.scan_hz);
  const ringKinetics = program.autoTiming ? kinetics : undefined;
  if (ringKinetics && (!Number.isSafeInteger(ringKinetics.ringLeadUs) || ringKinetics.ringLeadUs < 1))
    throw new Error("Invalid calibrated ring lead");
  const margin = ringMargin(program, triggerDelayUs, ringKinetics);
  if (!Number.isSafeInteger(margin) || margin < 1) throw new Error("Invalid ring margin");
  const leadUs = margin + Math.max(0, -triggerDelayUs);
  const throughUs = periodUs + (ringKinetics ? triggerDelayUs : Math.max(0, triggerDelayUs) + margin);
  return { leadUs, throughUs };
}

export function planRing(o: LocalScan): AngularTrajectory {
  const { profile, durationUs, waveformUs, ringOffsetUs, exposure, model, initial } = o;
  const { entryUs: first, exitUs, baselineMm, shiftRad } = model;
  const last = durationUs - exitUs;
  if (profile?.scan_mode !== "ellipse") throw new Error("Ring requires an ellipse profile");
  const periodUs = sweepUs(profile.scan_hz);
  if (!Number.isSafeInteger(periodUs) || periodUs < 1 || last - first < periodUs ||
      exposure.tOffsetUs < first || exposure.tOffsetUs + exposure.pulseUs > last)
    throw new Error("Invalid visit lead, period or tail");
  if (!Number.isSafeInteger(ringOffsetUs) || ringOffsetUs < 0 || ringOffsetUs >= periodUs)
    throw new Error("Invalid ring phase offset");
  const knots = new Set([0, first, last, durationUs]);
  const firstCycle = Math.floor((first - waveformUs) / periodUs) + 1;
  for (let t = waveformUs + firstCycle * periodUs; t < last; t += periodUs) knots.add(t);
  const held = initial.position;
  const incoming = moving(initial.velocity.left) || moving(initial.velocity.right);
  const center = o.aimAt(incoming ? 0 : first / 2);
  const startPhase = (first - waveformUs + ringOffsetUs) / periodUs;
  const geometry = { profile, previousAngles: held, center, distanceMm: o.distanceMm, baselineMm, shiftRad,
    centerAfterUs: incoming ? o.aimAt(1) : undefined };
  const launchVelocity: Partial<AnglePair> = {};
  const transfer = transferProgress(first, model.transferRampUs, knots);
  const entry = (side: keyof AnglePair) => {
    const spiral = (t: number) => {
      const u = t / first;
      const w = transfer(u);
      const p = scanAt(o, first * (0.5 + integratedStep(u)))[side];
      return { x: held[side].x + w * (p.x - held[side].x), y: held[side].y + w * (p.y - held[side].y) };
    };
    const path = approach(geometry, side, first, periodUs, initial.velocity[side]);
    if (!path) return spiral;
    const { radial, phase, rate, arc, advance } = path;
    // Pick the winding closest to the incoming motion. Fade out the polar path
    // before a phase mismatch would force a jump of a whole turn.
    const error = forwardTurns(phase + advance / periodUs, startPhase + 0.5) - 0.5;
    const weight = path.weight * fade(Math.abs(error), maxEyeSpread, 0.45);
    if (!weight) return spiral;
    const start = first + (phase - startPhase) * periodUs;
    const advanceAt = exteriorAdvance(arc, first, radial);
    if (arc < first / 2 && distributedTurnWeight(radial) < 1) knots.add(Math.round(first - 2 * arc));
    const polar = (t: number) => {
      const u = t / first, w = smoothStep(u);
      const time = start + advanceAt(u) + rate * first * (u - integratedStep(u)) + error * periodUs * w;
      return scanAt(o, time, incoming ? t : first * (0.5 + integratedStep(u)), 1 + (radial - 1) * (1 - transfer(u)));
    };
    if (incoming) {
      const jet = boundaryJet(polar, 0, first, 4);
      launchVelocity[side] = { x: weight * 1e6 * jet(side, "x").v, y: weight * 1e6 * jet(side, "y").v };
    }
    return (t: number) => {
      const p = polar(t)[side];
      if (weight === 1) return p;
      const q = spiral(t);
      return { x: q.x + weight * (p.x - q.x), y: q.y + weight * (p.y - q.y) };
    };
  };
  const left = o.eyes !== "R" ? entry("left") : () => held.left;
  const right = o.eyes !== "L" ? entry("right") : () => held.right;
  const anglesAt = (t: number) => {
    if (t < first) return { left: left(t), right: right(t) };
    if (t <= last) return scanAt(o, t);
    const u = (t - last) / exitUs;
    return scanAt(o, last + exitUs * (u - integratedStep(u)));
  };
  return withInitialVelocity(o, { anglesAt, knots, durationUs, transferUs: first, exposure }, launchVelocity);
}
