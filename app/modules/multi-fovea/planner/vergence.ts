// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Size } from "core/Geometry";
import { inverseTriangulate } from "@lib/stereo";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { RollingVergenceTelemetry, StereoObservation, TargetExposure } from "../contract";
import type { VisitEvent } from "@orchestrator/visit-controller";
import { wideVergenceCrop } from "./vergence-crop";
import { fixedVergenceToleranceUs, trackingVergenceToleranceUs } from "../vergence-sync";
import { stripVerticalRangePx } from "../stereo-match";
import type { VisitJournal } from "./journal";
import type { PlannedVisit } from "./loop";
import { predictedVisitAngle } from "./prediction";
import { reach, type RollingField } from "./field";
import { DEFAULT_VERGENCE, type Target, type TargetRoster } from "./targets";

export type StereoProjection = {
  size: Size;
  sizes?: Record<"L" | "R", Size>;
  focal: { L: Point2d; R: Point2d };
  homography: CalibratedTriple["conv"]["A2H"];
};

export function stereoProjection(t: CalibratedTriple): StereoProjection | undefined {
  const zoom = (eye: "L" | "R") => t.zoomOverride ?? t.magnification?.[eye];
  const l = zoom("L"), r = zoom("R");
  if (!t.undistort || !l || !r) return;
  const size = (eye: "L" | "R") => ({
    width: t.leases[eye].camera.getFeatureInt("Width"),
    height: t.leases[eye].camera.getFeatureInt("Height"),
  });
  const left = size("L"), right = size("R");
  const f = t.undistort.focal;
  const focal = (scale: number) => ({ x: f.x * scale, y: f.y * scale });
  return { size: left, sizes: { L: left, R: right }, focal: { L: focal(l), R: focal(r) }, homography: t.conv.A2H };
}

type Pair = { exposure: TargetExposure; turn: PlannedVisit; receivedMs: number };
type EyeEvidence = Partial<Record<"L" | "R", { disparity: number; dy: number }>>;

type State = {
  revision: number;
  generation: number;
  pending: Pair[];
  telemetry: RollingVergenceTelemetry;
  lastWideUs?: number;
  lastWideMatchMs?: number;
  wideCandidate?: { run: number; atUs: number; measured: number; eyes: EyeEvidence; count: number };
  previousCommand?: { disparity: number; issuedMs: number };
  candidate?: { run: number; measured: number; verticalErrorMrad: number };
};

export class RollingVergence {
  private pausedId?: string;
  private readonly states = new Map<string, State>();

  constructor(private readonly baseline: number, private readonly projection: StereoProjection | undefined,
              private readonly journal: VisitJournal, private readonly field?: RollingField) {}

  sync(roster: TargetRoster) {
    for (const id of this.states.keys())
      if (!roster.get(id)) this.states.delete(id);
    for (const { id, revision, generation, location, enabled, eyes, program, autoVergence, distanceMm: manual } of roster.list()) {
      if (!enabled || !autoVergence || (program.kind !== "object" && eyes !== "stereo")) {
        this.states.delete(id);
        continue;
      }
      const prior = this.states.get(id);
      if (prior?.revision === revision) continue;
      const distanceMm = location.kind === "track" && prior?.generation === generation
        ? prior.telemetry.distanceMm : manual;
      this.states.set(id, {
        revision, generation, pending: [],
        telemetry: { id, distanceMm, status: this.projection ? "waiting" : "hold",
          reason: this.projection ? null : "Stereo calibration unavailable" },
      });
    }
  }

  telemetry() {
    return Array.from(this.states.values(), ({ telemetry }) => telemetry.id === this.pausedId
      ? { ...telemetry, status: "hold" as const, reason: "Manual aim" } : telemetry);
  }

  distance(target: Target, maxAimX: number) {
    const state = this.states.get(target.id);
    if (!state || state.revision !== target.revision) return null;
    const distance = state.telemetry.distanceMm;
    if (!distance) return null;
    if (!this.field) return distance;
    const left = target.eyes === "R" ? Infinity : reach(this.field, "L", 0);
    const right = target.eyes === "L" ? Infinity : reach(this.field, "R", Math.PI);
    const limit = Math.min(left, right);
    const room = Math.tan(limit) - Math.tan(maxAimX);
    return room > 0 ? Math.max(distance, this.baseline / (2 * room)) : null;
  }

  setManualTarget(id?: string) {
    this.pausedId = id;
    if (!id) return;
    const state = this.states.get(id);
    if (!state) return;
    state.pending.length = 0;
    state.candidate = undefined;
    state.previousCommand = undefined;
    state.wideCandidate = undefined;
  }

  marker(exposure: TargetExposure, turn: PlannedVisit, event?: VisitEvent, responseDelayUs = 0, clockReady = false) {
    if (exposure.steered || exposure.id === this.pausedId) return;
    const state = this.states.get(exposure.id);
    if (!state || !this.projection || exposure.revision !== state.revision) return;
    if (turn.target.program.kind === "object") {
      const expected = turn.schedule.markers[exposure.marker]?.cameras;
      const crop = event && clockReady && this.field && expected?.length === exposure.eyes.length
        ? wideVergenceCrop(exposure, turn, event, responseDelayUs, this.projection, this.field) : undefined;
      if (!crop) {
        state.telemetry = { ...state.telemetry, status: "hold",
          reason: clockReady ? "Object exposure pose unavailable" : "Wide camera clock unavailable" };
        return;
      }
      exposure.wideVergence = crop;
    } else {
      const sizes = this.projection.sizes;
      if (sizes && (sizes.L.width !== sizes.R.width || sizes.L.height !== sizes.R.height)) {
        state.telemetry = { ...state.telemetry, status: "hold", reason: "Stereo frame dimensions differ" };
        return;
      }
      if (!exposure.paired) {
        state.telemetry = { ...state.telemetry, status: "hold", reason: "Stereo exposure was not synchronized" };
        return;
      }
    }
    state.pending.push({ exposure, turn, receivedMs: performance.now() });
    if (state.pending.length > 4) state.pending.shift();
  }

  observe(observation: StereoObservation) {
    const { id, revision, run, visit, marker, match } = observation;
    const state = this.states.get(id);
    if (!state || state.revision !== revision || !this.projection) return false;
    const i = state.pending.findIndex(({ exposure: e }) => e.run === run && e.visit === visit && e.marker === marker);
    if (i < 0) return false;
    const { turn, exposure, receivedMs } = state.pending[i];
    state.pending.splice(0, i + 1);
    const previous = state.candidate;
    state.candidate = undefined;
    if (performance.now() - receivedMs > 250) return false;
    const { size, focal, homography } = this.projection;
    const { width, height } = size;
    const usedDistanceMm = turn.vergenceDistanceMm ?? null;
    let verticalErrorPx: number | null = null, verticalErrorMrad: number | null = null;
    const publish = (reason: string | null, distanceMm = state.telemetry.distanceMm) => {
      state.telemetry = { id, distanceMm, status: reason ? "hold" : "tracking", reason };
      if (this.journal.active) this.journal.event({
        kind: "stereo-vergence", run, visit, marker, id, revision, match, wide: observation.wide,
        verticalErrorPx, verticalErrorMrad, usedDistanceMm, distanceMm, reason,
      });
      return true;
    };
    const usedDisparity = this.baseline / (usedDistanceMm ?? Infinity);
    const { minScore, response, maxStepMrad } = turn.target.vergence ?? DEFAULT_VERGENCE;
    const prior = this.baseline / (state.telemetry.distanceMm ?? Infinity);
    const apply = (measured: number, gain: number) => {
      const limit = maxStepMrad / 1000;
      const step = Math.max(-limit, Math.min(limit, gain * (measured - prior)));
      const next = Math.max(0, prior + step);
      const distance = next > 0.00005 ? this.baseline / next : null;
      if (Math.abs(step) > 0.00001) {
        state.pending.length = 0;
        state.previousCommand = { disparity: usedDisparity, issuedMs: performance.now() };
        if (turn.target.program.kind === "object") return publish("Verifying wide correction", distance);
      }
      return publish(null, distance);
    };
    if (turn.target.program.kind === "object") {
      const crop = exposure.wideVergence;
      const wide = observation.wide;
      if (!crop || !wide || !(Math.abs(wide.atUs - crop.atUs) <= (crop.velocityPxPerUs
            ? trackingVergenceToleranceUs : fixedVergenceToleranceUs)) ||
          wide.atUs < (state.lastWideUs ?? -Infinity)) {
        return performance.now() - (state.lastWideMatchMs ?? -Infinity) < 500 ||
          publish("Waiting for synchronized wide frame");
      }
      const command = state.previousCommand;
      if (command?.disparity === usedDisparity) {
        return publish(performance.now() - command.issuedMs > 500
          ? "Correction limited by current mirror aim" : "Waiting for corrected exposure");
      }
      const focal = this.field!.focal;
      const eyes: EyeEvidence = {};
      const measurements: number[] = [];
      let strong = true;
      for (const eye of exposure.eyes) {
        const hit = wide.matches?.[eye], projection = crop.eyes[eye]!;
        if (!hit || !(hit.score >= minScore && hit.score <= 1) ||
            !(Math.abs(hit.dx) < 60 && Math.abs(hit.dy) / focal.y <= 0.004)) return publish("Uncertain wide match");
        const disparity = 2 * (eye === "L" ? 1 : -1) * (projection.toe + hit.dx / focal.x);
        if (!(disparity > -0.001 && disparity < 0.06)) return publish("Disparity outside range");
        measurements.push(disparity);
        eyes[eye] = { disparity, dy: hit.dy };
        strong &&= hit.score >= Math.max(0.88, minScore) && Math.abs(hit.dy) <= 2;
      }
      if (measurements.length === 2) {
        // A shift shared by both images contributes opposite signed depth errors.
        // Their average cancels it, provided the difference remains bounded.
        const difference = Math.abs(measurements[0] - measurements[1]);
        if (difference > 0.005) {
          state.wideCandidate = undefined;
          return publish("Wide matches disagree");
        }
        strong &&= difference <= 0.001;
      }
      const measured = measurements.reduce((sum, value) => sum + value, 0) / measurements.length;
      state.lastWideMatchMs = performance.now();
      const candidate = state.wideCandidate;
      const recent = candidate?.run === run && wide.atUs - candidate.atUs <= 500_000 ? candidate : undefined;
      if (wide.atUs === state.lastWideUs) {
        // Separate shutters may see the same wide frame. Check the second
        // eye for agreement while requiring a fresh frame for confirmation.
        if (recent?.atUs === wide.atUs && exposure.eyes.some(eye => !recent.eyes[eye])) {
          if (Math.abs(recent.measured - measured) > 0.005) {
            state.wideCandidate = undefined;
            return publish("Wide matches disagree");
          }
          state.wideCandidate = { ...recent, measured: (recent.measured + measured) / 2,
            eyes: { ...recent.eyes, ...eyes } };
        }
        return state.telemetry.status === "tracking" || publish("Confirming wide match");
      }
      state.lastWideUs = wide.atUs;
      state.previousCommand = undefined;
      const consistent = recent && Math.abs(recent.measured - measured) <= 0.001 &&
        exposure.eyes.every(eye => {
          const old = recent.eyes[eye], next = eyes[eye]!;
          return !old || (Math.abs(old.disparity - next.disparity) <= 0.0015 && Math.abs(old.dy - next.dy) <= 2);
        });
      const count = consistent ? recent.count + 1 : 1;
      state.wideCandidate = { run, atUs: wide.atUs, measured, eyes, count };
      const direct = strong && measurements.length === 2;
      if (!direct && count < (strong ? 2 : 3)) return publish("Confirming wide match");
      const precision = (measurements.length === 2 ? 1 : 2) / focal.x;
      if (Math.abs(measured - prior) <= precision) return publish(null);
      state.wideCandidate = undefined;
      return apply(measured, strong ? 1 : response);
    }
    const command = state.previousCommand;
    if (command?.disparity === usedDisparity) {
      state.candidate = previous;
      return publish(performance.now() - command.issuedMs > 500
        ? "Correction limited by current mirror aim" : "Waiting for corrected exposure");
    }
    state.previousCommand = undefined;
    const strip = turn.target.program.kind === "strip";
    if (!match || !(match.score >= minScore && match.score <= 1 &&
        Math.abs(match.dx) <= width * (strip ? .5 : .75) &&
        Math.abs(match.dy) <= (strip ? stripVerticalRangePx : 96))) return publish("Uncertain stereo match");
    const pulse = turn.schedule.markers[marker];
    const center = predictedVisitAngle(turn.target, turn.estimate, turn.schedule.startUs + pulse.tOffsetUs + pulse.pulseUs / 2);
    if (!center) return publish("Track expired");
    const used = usedDistanceMm ?? Infinity;
    const angles = inverseTriangulate(center, this.baseline, used);
    const project = (eye: "L" | "R", sign: number) => {
      const h = homography[eye](eye === "L" ? angles.l : angles.r);
      const x = (width + sign * match.dx) / 2, y = (height + sign * match.dy) / 2;
      const w = h[6] * x + h[7] * y + h[8];
      return {
        x: ((h[0] * x + h[1] * y + h[2]) / w - width / 2) / focal[eye].x,
        y: (h[3] * x + h[4] * y + h[5]) / w - height / 2,
      };
    };
    const left = project("L", 1), right = project("R", -1);
    verticalErrorPx = left.y - right.y;
    verticalErrorMrad = 1000 * (left.y / focal.L.y - right.y / focal.R.y);
    // Scan images can carry a persistent rectified vertical offset. Compare
    // its signed angular residual across exposures before adjusting depth.
    if (!(Math.abs(verticalErrorMrad) < (strip ? 4 : 2.5))) return publish("Vertical mismatch");
    // Add residual disparity to the convergence actually used for this exposure.
    // Intervening uploads may already have changed the next command.
    const measured = this.baseline / used + left.x - right.x;
    if (!(measured > -0.001 && measured < 0.06)) return publish("Disparity outside range");
    if (strip || Math.abs(verticalErrorPx) >= 12) {
      state.candidate = { run, measured, verticalErrorMrad };
      if (previous?.run !== run || Math.abs(previous.measured - measured) > 0.001 ||
          Math.abs(previous.verticalErrorMrad - verticalErrorMrad) > 0.25)
        return publish("Confirming stereo match");
    }
    return apply(measured, response);
  }
}
