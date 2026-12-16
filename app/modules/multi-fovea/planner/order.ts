// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import { deepEqual } from "@lib/store-patch";
import type { AnglePair } from "./angular";
import { inField } from "./field";
import type { VisitRig } from "./loop";
import { selectRingJoin } from "./modes";
import { shortObjectSettle } from "./object";
import { compileVisitMotion, EntrySlewError, planVisitAngles } from "./motion";
import { freshTrackAt, predictedVisitAngle, type TargetPredictor } from "./prediction";
import { scheduleVisit, type ScheduleInput } from "./schedule";
import { TargetRoster, type PassEntry, type Target } from "./targets";
import { stationary, type AngularHandoff } from "./trajectory";

export type TourOrderMetric = "durationUs" | "angularTravelRad" | "peakAccelerationRadS2";
export const DEFAULT_TOUR_ORDER_METRICS: readonly TourOrderMetric[] =
  ["durationUs", "angularTravelRad", "peakAccelerationRadS2"];

type Previous = {
  handoff?: AngularHandoff; startUs: number; endUs: number; closeUs?: number; bankReleasedUs?: number;
  exposures: ScheduleInput["previous"];
};
export type TourOrderInput = {
  entries: readonly PassEntry[];
  roster: TargetRoster;
  predictor: TargetPredictor;
  rig: VisitRig;
  initial: AnglePair;
  initialVelocity?: AnglePair;
  nowUs: number;
  previous?: Previous;
  metrics?: readonly TourOrderMetric[];
};

type VisitSchedule = ReturnType<typeof scheduleVisit>;
type TourVisit = { entry: PassEntry; schedule: VisitSchedule } | { entry: PassEntry; reason: string };
type Travel = Pick<Record<TourOrderMetric, number>, "angularTravelRad" | "peakAccelerationRadS2">;
type Result = Record<TourOrderMetric, number> & { visits: readonly TourVisit[]; skipped: number };
type Route = Result & { position: AnglePair; velocity?: AnglePair; previous: Previous;
  order: number[]; brake: Travel };
type Motion = Travel & {
  handoff: AngularHandoff;
  position: AnglePair;
  brake: Travel;
};
type MotionCheck = Motion | { reason: string; retryEntryUs?: number };
type Stop = {
  entry: PassEntry;
  target?: Target;
  fixed?: Point2d;
  aimAt: (t: number) => Point2d | undefined;
  motions: Map<string, MotionCheck>;
};

const eyes = ["left", "right"] as const;
const detailedShares = [0.25, 0.5, 0.75];
const coarseShares = [0.5];
const zeroTravel = { angularTravelRad: 0, peakAccelerationRadS2: 0 };
const exhaustiveLimit = 4;
const beamWidth = 4;
const slewRetries = 4;
const liveBudgetMs = 8;
const expired = Symbol();
// About three wide pixels at the demo focal length. Compare to the last
// search so many small movements still add up.
const aimToleranceRad = 0.1 * Math.PI / 180;
const minimumImprovement = 0.05;

export function bankReadyUs(rig: VisitRig, nowUs: number, bankReleasedUs: number) {
  return Math.max(nowUs, bankReleasedUs + (rig.bankPollAllowanceUs ?? 0));
}

function measure(trajectory: ReturnType<typeof planVisitAngles>, rig: VisitRig, coarse: boolean) {
  const positions = { left: rig.motion.A2V.L, right: rig.motion.A2V.R };
  const until = rig.directHandoff ? trajectory.handoff.tOffsetUs : trajectory.durationUs;
  const motionIntervals = coarse ? 8 : 16;
  const interval = until / motionIntervals;
  const times = new Set([0, trajectory.durationUs, trajectory.transferUs]);
  const boundaries = [...trajectory.knots].sort((a, b) => a - b);
  for (const [i, knot] of boundaries.entries()) {
    times.add(knot);
    if (i === 0) continue;
    const begin = boundaries[i - 1];
    for (const share of coarse ? coarseShares : detailedShares) times.add(Math.round(begin + (knot - begin) * share));
  }
  for (let i = 1; i < motionIntervals; i++) times.add(Math.round(i * interval));
  const knots = [...times].sort((a, b) => a - b);
  let from = trajectory.anglesAt(0);
  const fromVolts = { left: positions.left(from.left), right: positions.right(from.right) };
  const previousV: Partial<AnglePair> = {};
  let previousDt = 0;
  const travel = { ...zeroTravel }, brake = { ...zeroTravel };
  let peakVoltage = 0;
  let peakSlew = 0;
  let peakAfterTransfer = 0;
  for (let i = 1; i < knots.length; i++) {
    const t = knots[i];
    const point = trajectory.anglesAt(t);
    const dt = (t - knots[i - 1]) / 1e6;
    const span = t <= until ? travel : brake;
    for (const eye of eyes) {
      const previous = from[eye], next = point[eye];
      const dx = next.x - previous.x, dy = next.y - previous.y;
      span.angularTravelRad += Math.hypot(dx, dy);
      const velocity = { x: dx / dt, y: dy / dt };
      const pv = previousV[eye];
      if (pv) span.peakAccelerationRadS2 = Math.max(span.peakAccelerationRadS2,
        2 * Math.hypot(velocity.x - pv.x, velocity.y - pv.y) / (dt + previousDt));
      previousV[eye] = velocity;
      const volts = positions[eye](next), previousVolts = fromVolts[eye];
      peakVoltage = Math.max(peakVoltage, Math.abs(volts.x), Math.abs(volts.y));
      const slew = Math.max(Math.abs(volts.x - previousVolts.x), Math.abs(volts.y - previousVolts.y)) / (dt * 1000);
      peakSlew = Math.max(peakSlew, slew);
      if (t > trajectory.transferUs) peakAfterTransfer = Math.max(peakAfterTransfer, slew);
      fromVolts[eye] = volts;
    }
    from = point;
    previousDt = dt;
  }
  return { ...travel, brake, position: from, handoff: trajectory.handoff, peakVoltage, peakSlew, peakAfterTransfer };
}

function simulator(input: TourOrderInput, deadline?: number) {
  const { entries, roster, predictor, rig, initial, initialVelocity, nowUs, previous } = input;
  const startUs = Math.max(nowUs, previous?.handoff ? previous.startUs + previous.handoff.tOffsetUs : previous?.endUs ?? rig.runOriginUs);
  const stops = entries.map((entry): Stop => {
    const target = roster.resolve(entry);
    const steer = target && rig.steering?.(target);
    const fixed = steer ?? (target?.location.kind === "fixed" ? target.location.angle : undefined);
    const estimate = target && !fixed ? predictor.snapshot(target) : undefined;
    const fresh = target && freshTrackAt(target, estimate, Math.max(nowUs, estimate?.generatedAtUs ?? nowUs));
    return { entry, target, fixed, motions: new Map(),
      aimAt: (t: number) => {
        const point = fixed ?? (fresh && target ? predictedVisitAngle(target, estimate, t + (rig.responseDelayUs ?? 0)) : undefined);
        if (point && target && rig.field && !inField(rig.field, target.eyes, point)) return;
        return point;
      },
    };
  });
  const seed: Route = {
    visits: [], order: [], skipped: 0, position: initial, velocity: initialVelocity,
    durationUs: 0, ...zeroTravel, brake: zeroTravel,
    previous: previous ?? { startUs: nowUs, endUs: rig.runOriginUs, exposures: {} },
  };
  function extend(route: Route, i: number): Route {
    if (deadline !== undefined && performance.now() >= deadline) throw expired;
    const stop = stops[i], { entry, target } = stop;
    const order = [...route.order, i];
    const skip = (reason: string) => ({ ...route, order, skipped: route.skipped + 1, visits: [...route.visits, { entry, reason }] });
    if (!target) return skip("Target no longer available");
    const { program, eyes } = target;
    const incoming = route.previous.handoff;
    const hasPredecessor = !!(route.previous.bankReleasedUs !== undefined || previous);
    const bankFreeUs = hasPredecessor ? bankReadyUs(rig, nowUs, route.previous.bankReleasedUs ?? route.previous.startUs) : nowUs;
    const clock = {
      ...rig, program, eyes, bankFreeUs,
      preparationUs: rig.uploadPreparationUs?.(target) ?? rig.preparationUs,
      stationaryObject: target.location.kind === "fixed",
      handoffUs: incoming && route.previous.startUs + incoming.tOffsetUs,
      stretchTransfer: hasPredecessor,
      previousEndUs: route.previous.endUs, previous: route.previous.exposures,
      previousCloseUs: route.previous.closeUs,
    };
    let entryUs = clock.entryUs;
    for (let retry = 0; ; retry++) {
      if (deadline !== undefined && performance.now() >= deadline) throw expired;
      try {
        let schedule = scheduleVisit({ ...clock, entryUs,
          shortObjectSettleUs: shortObjectSettle(rig, target, entryUs, clock.handoffUs === undefined ? undefined : incoming) });
        const { position, velocity } = schedule.directHandoff ? incoming! : route;
        const { left, right } = position;
        if (program.kind === "ring") {
          const ringJoinPhaseUs = selectRingJoin(rig, target, position, stop.aimAt, schedule, velocity);
          if (ringJoinPhaseUs !== undefined) schedule = scheduleVisit({ ...clock, entryUs, ringJoinPhaseUs });
        }
        const { startUs: start, endUs, nextPrevious: exposures } = schedule;
        const ringJoinPhaseUs = start + schedule.entryUs - schedule.waveformUs + schedule.ringOffsetUs;
        const key = stop.fixed
          ? [schedule.entryUs, ringJoinPhaseUs, endUs - start, left.x, left.y, right.x, right.y,
             velocity?.left.x, velocity?.left.y, velocity?.right.x, velocity?.right.y].join(",") : undefined;
        let motion = key !== undefined ? stop.motions.get(key) : undefined;
        if (!motion) {
          const aimAt = (t: number) => {
            const point = stop.aimAt(start + t);
            if (!point) throw new Error("Predicted aim unavailable");
            return point;
          };
          const end = stop.aimAt(endUs - schedule.exitUs);
          if (!end) throw new Error("Track expires before the visit finishes");
          const distanceMm = target.autoVergence && rig.vergenceDistance
            ? rig.vergenceDistance(target, Math.max(Math.abs(aimAt(schedule.entryUs).x), Math.abs(end.x))) : target.distanceMm;
          const limits = rig.motion;
          const request = { ...limits, ...schedule, distanceMm, field: rig.field, aimAt: stop.aimAt,
            previousAngles: position, previousVelocity: velocity,
            previous: { left: limits.A2V.L(left), right: limits.A2V.R(right) } };
          const trajectory = planVisitAngles(request, velocity ? { position, velocity } : stationary(position));
          const coarse = deadline !== undefined;
          const sampled = measure(trajectory, rig, coarse);
          motion = sampled;
          // Check potentially limiting visits on the same adaptive voltage grid
          // used for upload. The coarse forecast can understate peak slew.
          const clippedScan = rig.field && schedule.profile;
          if (coarse) {
            if (sampled.peakVoltage > limits.voltageLimit) motion = { reason: "Visit voltage outside controller limit" };
            else if (sampled.peakAfterTransfer > limits.maxSlewVoltsPerMs) motion = { reason: "Visit exceeds the rolling slew limit" };
            else if (sampled.peakSlew > limits.maxSlewVoltsPerMs) {
              const stretch = Math.ceil((rig.field ? 1.03 : 1) * trajectory.transferUs * sampled.peakSlew / limits.maxSlewVoltsPerMs);
              motion = { reason: "Approach exceeds the rolling slew limit",
                retryEntryUs: stretch + schedule.entryUs - trajectory.transferUs };
            }
          } else if (clippedScan || !(sampled.peakVoltage < 0.8 * limits.voltageLimit && sampled.peakSlew < 0.75 * limits.maxSlewVoltsPerMs) ||
              limits.maxSamples < 256 || limits.toleranceVolts < 0.003) {
            try {
              const compiled = compileVisitMotion(request);
              motion = { ...sampled, handoff: compiled.handoff, position: compiled.samples.at(-1)!.angles };
            } catch (error) {
              motion = { reason: error instanceof Error ? error.message : String(error),
                retryEntryUs: error instanceof EntrySlewError ? error.entryUs : undefined };
            }
          }
          if (key !== undefined) stop.motions.set(key, motion);
        }
        if ("reason" in motion) {
          const stretch = motion.retryEntryUs;
          if (stretch === undefined || stretch <= entryUs || retry >= slewRetries) throw new Error(motion.reason);
          const margin = retry === 0 ? 0 : Math.ceil((stretch - entryUs) / 2);
          entryUs = stretch + margin;
          continue;
        }
        const handoff = rig.directHandoff ? motion.handoff : undefined;
        const brake = schedule.directHandoff ? zeroTravel : route.brake;
        const lastMarker = schedule.markers.at(-1)!;
        const closeUs = start + lastMarker.tOffsetUs + lastMarker.pulseUs;
        const bankReleasedUs = Math.max(start, route.previous.closeUs ?? start);
        return { ...route, order, position: motion.position, velocity: undefined,
          visits: [...route.visits, { entry, schedule }],
          previous: { startUs: start, endUs, exposures, handoff, closeUs, bankReleasedUs }, brake: motion.brake,
          durationUs: (handoff ? start + handoff.tOffsetUs : endUs) - startUs,
          angularTravelRad: route.angularTravelRad + brake.angularTravelRad + motion.angularTravelRad,
          peakAccelerationRadS2: Math.max(route.peakAccelerationRadS2, brake.peakAccelerationRadS2, motion.peakAccelerationRadS2),
        };
      } catch (error) {
        if (clock.handoffUs === undefined) return skip(error instanceof Error ? error.message : String(error));
        clock.handoffUs = undefined;
        entryUs = clock.entryUs;
      }
    }
  }
  return { seed, extend, stops, indices: entries.map((_, i) => i) };
}

/** Forecast a pass from the current pose, sampled aims and camera deadlines. */
export function simulateTourOrder(input: TourOrderInput): Result {
  const { seed, extend, indices } = simulator(input);
  return publicResult(finish(indices.reduce(extend, seed)));
}

function finish(route: Route) {
  const { previous: { handoff, startUs, endUs }, brake } = route;
  if (!handoff || route.skipped === route.visits.length) return route;
  return { ...route, durationUs: route.durationUs + endUs - startUs - handoff.tOffsetUs,
    angularTravelRad: route.angularTravelRad + brake.angularTravelRad,
    peakAccelerationRadS2: Math.max(route.peakAccelerationRadS2, brake.peakAccelerationRadS2) };
}

function publicResult({ durationUs, angularTravelRad, peakAccelerationRadS2, visits, skipped }: Route): Result {
  return { durationUs, angularTravelRad, peakAccelerationRadS2, visits, skipped };
}

function metricsFor(input: TourOrderInput) {
  return input.metrics ?? input.rig.orderMetrics ?? DEFAULT_TOUR_ORDER_METRICS;
}

function comparator(input: TourOrderInput) {
  const metrics = metricsFor(input);
  return (a: Route, b: Route) => {
    if (a.skipped !== b.skipped) return a.skipped - b.skipped;
    for (const metric of metrics) {
      const tolerance = metric === "durationUs" ? 0 : 1e-8;
      const difference = a[metric] - b[metric];
      if (Math.abs(difference) > tolerance) return difference;
    }
    for (let i = 0; i < a.order.length; i++) {
      const difference = a.order[i] - b.order[i];
      if (difference) return difference;
    }
    return 0;
  };
}

/** Compare all small tours. For larger tours keep a bounded frontier of partial routes. */
export function optimizeTourOrder(input: TourOrderInput) {
  const { best, candidates, exhaustive } = searchTour(input, simulator(input));
  return { ...publicResult(best), order: best.order.map(i => input.entries[i]), candidates,
    method: exhaustive ? "exhaustive" as const : "bounded" as const };
}

function searchTour(input: TourOrderInput, { seed, extend, indices }: ReturnType<typeof simulator>) {
  const compare = comparator(input);
  const exhaustive = indices.length <= exhaustiveLimit;
  let candidates = 0;
  let best: Route;
  if (exhaustive) {
    best = seed;
    function walk(route: Route, remaining: number[]) {
      if (!remaining.length) {
        const final = finish(route);
        if (candidates++ === 0 || compare(final, best) < 0) best = final;
        return;
      }
      for (const i of remaining) walk(extend(route, i), remaining.filter(j => j !== i));
    }
    walk(seed, indices);
  } else {
    best = finish(indices.reduce(extend, seed));
    let frontier = [seed];
    for (let i = 0; i < indices.length; i++) {
      const next = frontier.flatMap(route => indices.filter(j => !route.order.includes(j)).map(j => extend(route, j)));
      if (i === indices.length - 1) {
        candidates = next.length + 1;
        for (const route of next) {
          const final = finish(route);
          if (compare(final, best) < 0) best = final;
        }
        break;
      }
      next.sort(compare);
      frontier = next.slice(0, beamWidth);
    }
  }
  return { best, candidates, exhaustive };
}

function liveOrder(input: TourOrderInput, { seed, extend, indices, stops }: ReturnType<typeof simulator>) {
  const compare = comparator(input);
  const fixedCycle = !input.previous && input.rig.cacheFixedMotion &&
    metricsFor(input)[0] === "durationUs" &&
    stops.every(({ target }) => target?.location.kind === "fixed" && !target.autoVergence &&
      !input.rig.steering?.(target));
  const phaseLocked = fixedCycle ? indices.filter(i => {
    const program = stops[i].target?.program;
    return program?.kind === "strip" && program.profile.scan_mode === "linear";
  }) : [];
  const anchor = phaseLocked.length === 1 ? phaseLocked[0] : undefined;
  let best: Route | undefined;
  function score(route: Route) {
    // A live pass can hand off again when the next pass opens.
    if (!best || compare(route, best) < 0) best = route;
  }
  function search(route: Route, remaining: number[]) {
    if (!remaining.length) return score(route);
    const next = remaining.map(i => extend(route, i)).sort(compare);
    for (const candidate of next) {
      const selected = candidate.order.at(-1);
      search(candidate, remaining.filter(i => i !== selected));
    }
  }
  try {
    if (anchor === undefined) {
      score(indices.reduce(extend, seed));
      search(seed, indices);
    } else {
      // Start the fixed cycle on its only phase-locked visit. An
      // unphased first trigger could otherwise stretch its first revisit
      // interval while waiting for the following strip's initial phase.
      const remaining = indices.filter(i => i !== anchor);
      const first = extend(seed, anchor);
      score(remaining.reduce(extend, first));
      search(first, remaining);
      // If no anchored route can visit every target, permit other starts.
      if (best && best.skipped) search(seed, indices);
    }
  } catch (error) {
    if (error !== expired) throw error;
  }
  return best;
}

export type PassOrder = {
  entries: readonly PassEntry[];
  order: readonly number[];
  targets: readonly ReturnType<typeof orderSettings>[];
  aims: readonly (Point2d | undefined)[];
  metrics: readonly TourOrderMetric[];
  triggerDelayUs?: number;
};

function orderSettings(target?: Target) {
  if (!target) return;
  // A dragged ROI can reseed the tracker. Like automatic strip orientation,
  // this changes the forecast but does not replace the target.
  const { id, enabledSince, eyes, distanceMm, autoVergence, autoSelected, location, program } = target;
  return { id, enabledSince, eyes, distanceMm, autoVergence, autoSelected,
    maxAgeUs: location.kind === "track" ? location.maxAgeUs : undefined,
    maxSpeedRadS: location.kind === "track" ? location.maxSpeedRadS : undefined,
    program: program.kind === "strip" && program.autoAxis
      ? { ...program, profile: { ...program.profile, scan_axis_deg: 0 } } : program };
}

function improves(best: Route, incumbent: Route, metrics: readonly TourOrderMetric[]) {
  if (best.skipped || incumbent.skipped) return best.skipped < incumbent.skipped;
  for (const metric of metrics) {
    const saving = incumbent[metric] - best[metric];
    if (Math.abs(saving) > 1e-8) return saving > minimumImprovement * incumbent[metric];
  }
  return false;
}

/** Retain only the permutation. All forecasts use this pass's snapshot and incoming handoff. */
export function planPassOrder(input: TourOrderInput, live: boolean, accepted?: PassOrder): PassOrder {
  const simulation = simulator(input, live ? performance.now() + liveBudgetMs : undefined);
  const { stops, seed, extend, indices } = simulation;
  const targets = stops.map(({ target }) => orderSettings(target));
  const aims = stops.map(stop => {
    const point = stop.aimAt(input.nowUs);
    return point && { ...point };
  });
  const metrics = metricsFor(input), triggerDelayUs = input.rig.triggerDelayUs;
  const prior = accepted && deepEqual(targets, accepted.targets) &&
    triggerDelayUs === accepted.triggerDelayUs && deepEqual(metrics, accepted.metrics) ? accepted : undefined;
  const steadyAim = prior && aims.every((point, i) => {
    const old = prior.aims[i];
    return point && old && Math.hypot(point.x - old.x, point.y - old.y) <= aimToleranceRad;
  });
  // Live visits refresh their observations before upload. A snapshot at the
  // pass boundary may expire during a forecast of an otherwise viable route.
  if (steadyAim && (live || stops.every(stop => stop.target?.location.kind === "fixed"))) return prior;
  let incumbent: Route | undefined;
  if (prior) {
    try {
      incumbent = prior.order.reduce(extend, seed);
      if (!live) incumbent = finish(incumbent);
    } catch (error) {
      if (error !== expired) throw error;
      return prior;
    }
    // An open route tends to revisit the previous endpoint immediately.
    // Don't flip a working cycle just to avoid its return leg for one pass.
    if (!incumbent.skipped && steadyAim) return prior;
  }
  const best = live ? liveOrder(input, simulation) : searchTour(input, simulation).best;
  if (prior && incumbent) {
    if (!best) return prior;
    if (!improves(best, incumbent, metrics)) {
      // A completed comparison resets the movement threshold. Keep the old
      // reference if missing observations made the comparison inconclusive.
      return incumbent.skipped ? prior : { ...prior, aims };
    }
  }
  const entries = best ? best.order.map(i => input.entries[i]) : input.entries;
  return { entries, order: best?.order ?? indices, targets, aims, metrics: [...metrics], triggerDelayUs };
}
