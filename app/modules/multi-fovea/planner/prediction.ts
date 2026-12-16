// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import type { Point2d } from "core/Geometry";
import { normalizeAxisDeg } from "@modules/mirror-link/scan";
import { MAX_TRACK_AGE_US } from "./defaults";
import type { Target } from "./targets";

export type Observation = {
  generation: number;
  atUs: number;
  // Camera time for velocity, independent of controller clock recalibration.
  sourceUs?: number;
  // Controller time when the estimate became available, if known.
  generatedAtUs?: number;
  // Angular span attributable to measurement jitter.
  noiseRad?: number;
  status: "seeded" | "tracked" | "lost";
  center: Point2d | null;
  stripAxisDeg?: number;
  stripLengthRad?: number;
  frameId?: string;
};

function angularVelocity(previous: Point2d, current: Point2d, intervalUs: number): Point2d {
  const scale = 1e6 / intervalUs;
  return {
    x: (current.x - previous.x) * scale,
    y: (current.y - previous.y) * scale,
  };
}

type StripAxisEstimate = { atUs: number; angleDeg: number; velocityDegS: number };

export type Estimate = Observation & {
  targetId: string; velocity: Point2d; acceleration?: Point2d; stripAxis?: StripAxisEstimate;
};

type Sample = { atUs: number; center: Point2d };
type AxisSample = { atUs: number; angleDeg: number; lengthRad?: number };
type Track = {
  estimate: Estimate; last?: Sample; samples: Sample[]; stationaryAnchor?: Point2d; axes?: AxisSample[];
};

const STRIP_SAMPLE_GAP_US = 100_000;
const STRIP_MAX_HORIZON_US = 250_000;
const STRIP_MAX_TURN_DEG = 40;
const axisDelta = (a: number, b: number) => normalizeAxisDeg(2 * (a - b)) / 2;

function fitStripAxis(axes: AxisSample[], atUs: number): StripAxisEstimate {
  const { angleDeg } = axes.at(-1)!;
  if (axes.length < 4 || axes.every(s => Math.abs(s.angleDeg - angleDeg) < 1.2))
    return { atUs, angleDeg, velocityDegS: 0 };
  const rates = axes.slice(1).map((s, i) => (s.angleDeg - axes[i].angleDeg) * 1e6 / (s.atUs - axes[i].atUs));
  const latest = rates.at(-1)!;
  const median = rates.sort((a, b) => a - b)[1];
  // Stop forecasting through a reversal even when the median still points the old way.
  return { atUs, angleDeg, velocityDegS: median * latest > 0 ? median : 0 };
}

export function predictedStripAxis(target: Target, estimate: Estimate | undefined, exposureMidpointUs: number,
                                   plannedAtUs = estimate?.atUs ?? exposureMidpointUs) {
  if (target.location.kind !== "track" || target.program.kind !== "strip" || !target.program.autoAxis ||
      estimate?.status !== "tracked" || estimate.generation !== target.generation || !estimate.stripAxis ||
      exposureMidpointUs < estimate.stripAxis.atUs ||
      plannedAtUs - estimate.stripAxis.atUs > Math.min(STRIP_SAMPLE_GAP_US, target.location.maxAgeUs)) return;
  const { atUs, angleDeg, velocityDegS } = estimate.stripAxis;
  const horizonUs = Math.min(STRIP_MAX_HORIZON_US, exposureMidpointUs - atUs);
  const turn = Math.max(-STRIP_MAX_TURN_DEG, Math.min(STRIP_MAX_TURN_DEG, velocityDegS * horizonUs / 1e6));
  return normalizeAxisDeg(angleDeg + turn);
}

const MAX_SAMPLES = 8;
const FALLBACK_NOISE_RAD = 0.0005;
const zero = { x: 0, y: 0 };

type MotionFit = {
  center: Point2d;
  velocity: Point2d;
  acceleration?: Point2d;
  stationary?: boolean;
  stopped?: boolean;
};

function motion(samples: Sample[], newest: Sample, noise: number, maxSpeed: number, maxAgeUs: number,
  stationaryAnchor?: Point2d): MotionFit {
  const xs = samples.map(sample => sample.center.x);
  const ys = samples.map(sample => sample.center.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const angularSpan = Math.max(maxX - minX, maxY - minY);
  const oldest = samples[0].center;
  const displacement = Math.max(Math.abs(newest.center.x - oldest.x), Math.abs(newest.center.y - oldest.y));
  // An oscillation inside the jitter envelope is stationary; a sustained drift
  // can accumulate across frames even if each step is smaller than one pixel.
  const withinAnchor = stationaryAnchor &&
    Math.max(Math.abs(newest.center.x - stationaryAnchor.x), Math.abs(newest.center.y - stationaryAnchor.y)) <= noise;
  if (samples.length >= 3 && angularSpan <= noise &&
      (stationaryAnchor ? withinAnchor : angularSpan === 0 || displacement < angularSpan * 0.75)) {
    return { center: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }, velocity: zero, stationary: true };
  }
  // Detect a stop when elapsed camera time implies several pixels of motion
  // but the target stays put. One exactly repeated center is enough after fast
  // travel; a noisy stop needs two agreeing intervals.
  const step = (a: Sample, b: Sample) => Math.max(
    Math.abs(b.center.x - a.center.x), Math.abs(b.center.y - a.center.y));
  const rate = (a: Sample, b: Sample) => step(a, b) / (b.atUs - a.atUs);
  const stopped = { center: newest.center, velocity: zero, stationary: true, stopped: true };
  if (samples.length >= 4) {
    const [a, b, c, d] = samples.slice(-4);
    const expected = Math.min(rate(a, b), rate(b, c)) * (d.atUs - c.atUs);
    if (expected > 8 * noise && step(c, d) === 0) return stopped;
  }
  if (samples.length >= 5) {
    const [a, b, c, d, e] = samples.slice(-5);
    const expected = Math.min(rate(a, b), rate(b, c)) * Math.min(d.atUs - c.atUs, e.atUs - d.atUs);
    const quiet = Math.max(noise, expected / 8);
    if (expected > 4 * noise && Math.max(step(c, d), step(d, e), step(c, e)) <= quiet) return stopped;
  }
  // Stop carrying the arrival velocity once five independent frames agree on
  // the new center. This also clears the motion history before a restart.
  const settlingSamples = 5;
  if (samples.length >= settlingSamples && samples.slice(-settlingSamples).every(({ center }) =>
    center.x === newest.center.x && center.y === newest.center.y)) {
    return stopped;
  }
  if (samples.length < 2) return { center: newest.center, velocity: zero };

  const spanUs = newest.atUs - samples[0].atUs;
  const times = samples.map(sample => (sample.atUs - newest.atUs) / spanUs);
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const tMean = mean(times);
  const tCentered = times.map(t => t - tMean);
  const variance = mean(tCentered.map(t => t * t));
  const slope = (values: number[]) => mean(values.map((value, i) => value * tCentered[i])) / variance;

  // Remove the linear component of time squared so curvature only enters when
  // it explains real deviations from constant velocity over several frames.
  const squares = times.map(t => t * t);
  const squareMean = mean(squares);
  const squareSlope = slope(squares);
  const curvature = squares.map((t2, i) => t2 - squareMean - squareSlope * tCentered[i]);
  const curvatureVariance = mean(curvature.map(value => value * value));
  const fit = (values: number[]) => {
    const relative = values.map(value => value - values[values.length - 1]);
    const linear = slope(relative);
    const intercept = mean(relative) - linear * tMean;
    const quadratic = samples.length >= 5 && curvatureVariance > 1e-6
      ? mean(relative.map((value, i) => value * curvature[i])) / curvatureVariance : 0;
    const drift = quadratic * Math.sqrt(curvatureVariance);
    const residual = Math.sqrt(mean(relative.map((value, i) =>
      (value - intercept - linear * times[i] - quadratic * curvature[i]) ** 2)));
    return { intercept, linear, quadratic, drift, residual };
  };
  const x = fit(xs), y = fit(ys);
  const drift = Math.hypot(x.drift, y.drift);
  const residual = Math.hypot(x.residual, y.residual);
  const span = spanUs / 1e6;
  const accelerationMagnitude = 2 * Math.hypot(x.quadratic, y.quadratic) / span ** 2;
  // Shrink weak curvature and bound the velocity change over the prediction window.
  const confidence = drift > Math.max(noise / 2, 2 * residual)
    ? Math.min(1 - Math.max(noise / 2, 2 * residual) / drift,
      maxSpeed / (accelerationMagnitude * maxAgeUs / 1e6)) : 0;
  const fittedVelocity = {
    x: (x.linear - x.quadratic * confidence * squareSlope) / span,
    y: (y.linear - y.quadratic * confidence * squareSlope) / span,
  };
  if (Math.hypot(fittedVelocity.x, fittedVelocity.y) > maxSpeed) {
    return { center: newest.center, velocity: angularVelocity(samples[samples.length - 2].center, newest.center,
      newest.atUs - samples[samples.length - 2].atUs) };
  }
  return {
    center: {
      x: newest.center.x + x.intercept + x.quadratic * confidence * (squareSlope * tMean - squareMean),
      y: newest.center.y + y.intercept + y.quadratic * confidence * (squareSlope * tMean - squareMean),
    },
    velocity: fittedVelocity,
    acceleration: confidence ? { x: 2 * x.quadratic * confidence / span ** 2,
      y: 2 * y.quadratic * confidence / span ** 2 } : undefined,
  };
}

export function predictedAngle(target: Target, state: Estimate | undefined, atUs: number,
                               maxHorizonUs?: number): Point2d | undefined {
  if (!target.enabled) return;
  if (target.location.kind === "fixed") return target.location.angle;
  const { aimOffset, maxAgeUs, maxSpeedRadS } = target.location;
  if (state?.status !== "tracked" || !state.center || state.targetId !== target.id || state.generation !== target.generation) return;
  const ageUs = atUs - state.atUs;
  if (!(ageUs >= 0 && ageUs <= (maxHorizonUs ?? maxAgeUs))) return;
  const dt = ageUs / 1e6;
  const { velocity, acceleration = zero, center } = state;
  if (!(Math.hypot(velocity.x, velocity.y) <= maxSpeedRadS &&
      Math.hypot(velocity.x + dt * acceleration.x, velocity.y + dt * acceleration.y) <= maxSpeedRadS)) return;
  return {
    x: center.x + dt * (velocity.x + dt * acceleration.x / 2) + aimOffset.x,
    y: center.y + dt * (velocity.y + dt * acceleration.y / 2) + aimOffset.y,
  };
}

/** Auto targets use the actual scheduled visit duration as their forecast
 *  horizon, up to the shared tracking safety limit. Measurement freshness
 *  is checked separately when binding that forecast to a visit. */
export function predictedVisitAngle(target: Target, state: Estimate | undefined, atUs: number) {
  return predictedAngle(target, state, atUs, target.autoSelected ? MAX_TRACK_AGE_US : undefined);
}

export function freshTrackAt(target: Target, estimate: Estimate | undefined, atUs: number) {
  return target.location.kind === "track" && estimate?.status === "tracked" &&
    atUs >= estimate.atUs && atUs - estimate.atUs <= target.location.maxAgeUs;
}

export class TargetPredictor {
  private tracks = new Map<string, Track>();

  observe(target: Target, observation: Observation): boolean {
    const { generation, atUs, sourceUs = atUs, generatedAtUs, noiseRad = FALLBACK_NOISE_RAD, center } = observation;
    if (!target.enabled || target.location.kind !== "track" || generation !== target.generation ||
        !Number.isSafeInteger(atUs) || !Number.isSafeInteger(sourceUs) ||
        (generatedAtUs !== undefined && !Number.isSafeInteger(generatedAtUs))) return false;
    const track = this.tracks.get(target.id);
    const previous = track?.estimate;
    if (previous && (generation < previous.generation ||
        generation === previous.generation && sourceUs <= (previous.sourceUs ?? previous.atUs))) return false;
    const estimate: Estimate = {
      ...observation, stripLengthRad: undefined, targetId: target.id, center: null, velocity: { x: 0, y: 0 },
      status: observation.status === "seeded" ? "seeded" : "lost",
    };
    const next: Track = { estimate, samples: [] };
    this.tracks.set(target.id, next);
    if (observation.status === "lost" || !center ||
        !Number.isFinite(center.x) || !Number.isFinite(center.y)) return true;

    // Keep the raw sample even on rejection so sustained overspeed cannot look stationary.
    next.last = { atUs: sourceUs, center: { ...center } };
    if (observation.status === "seeded") return true;
    const { maxAgeUs, maxSpeedRadS } = target.location;
    const last = previous?.generation === generation ? track?.last : undefined;
    const newest = next.last;
    const noise = Number.isFinite(noiseRad) && noiseRad >= 0 ? noiseRad : FALLBACK_NOISE_RAD;
    if (last && sourceUs - last.atUs <= maxAgeUs) {
      const step = angularVelocity(last.center, center, sourceUs - last.atUs);
      if (Math.hypot(step.x, step.y) > maxSpeedRadS) return true;
      const history = track!.samples.filter(sample => sourceUs - sample.atUs <= maxAgeUs);
      if (previous?.status === "tracked") next.samples = history.slice(-(MAX_SAMPLES - 1));
      // A seed or rejected point can gate speed, but never joins the fit history.
      const samples = next.samples.length ? [...next.samples, newest] : [last, newest];
      const stationaryAnchor = track?.stationaryAnchor;
      let model = motion(samples, newest, noise, maxSpeedRadS, maxAgeUs, stationaryAnchor);
      if (stationaryAnchor && !model.stationary &&
          Math.max(Math.abs(center.x - last.center.x), Math.abs(center.y - last.center.y)) > noise) {
        next.samples = [];
        model = motion([last, newest], newest, noise, maxSpeedRadS, maxAgeUs);
      }
      if (model.stopped) next.samples = [];
      estimate.center = model.center;
      estimate.velocity = model.velocity;
      estimate.acceleration = model.acceleration;
      if (model.stationary) next.stationaryAnchor = stationaryAnchor ?? model.center;
    } else {
      estimate.center = newest.center;
    }
    next.samples.push(newest);
    const { stripAxisDeg } = observation;
    if (target.program.kind === "strip") {
      const recentAxes = previous?.generation === generation && previous.status === "tracked" ? track?.axes : undefined;
      const lastAxis = recentAxes?.at(-1);
      const contiguous = lastAxis !== undefined && sourceUs - lastAxis.atUs <= Math.min(maxAgeUs, STRIP_SAMPLE_GAP_US);
      if (stripAxisDeg !== undefined && Number.isFinite(stripAxisDeg)) {
        const reference = contiguous ? lastAxis.angleDeg : target.program.profile.scan_axis_deg;
        const sample = { atUs: sourceUs, angleDeg: reference + axisDelta(stripAxisDeg, reference),
          lengthRad: observation.stripLengthRad };
        next.axes = contiguous ? [...recentAxes!.slice(-3), sample] : [sample];
        estimate.stripAxis = fitStripAxis(next.axes, atUs);
        const measured = next.axes.slice(-3).flatMap(a => a.lengthRad && a.lengthRad > 0 && Number.isFinite(a.lengthRad)
          ? [a.lengthRad] : []);
        if (measured.length === 3)
          estimate.stripLengthRad = measured.sort((a, b) => a - b)[1];
      } else if (contiguous) {
        // A center-only fit does not refresh the angular timestamp or forget a recent estimate.
        next.axes = recentAxes;
        estimate.stripAxis = previous?.stripAxis;
        estimate.stripLengthRad = previous?.stripLengthRad;
      }
    }
    estimate.status = "tracked";
    return true;
  }

  snapshot(target: Target): Estimate | undefined {
    const state = this.tracks.get(target.id)?.estimate;
    if (state && state.generation === target.generation) return structuredClone(state);
  }

  predict(target: Target, atUs: number): Point2d | undefined {
    return predictedAngle(target, this.tracks.get(target.id)?.estimate, atUs);
  }

  remove(id: string): void {
    this.tracks.delete(id);
  }
}
