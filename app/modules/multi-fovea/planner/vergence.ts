// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Size } from "core/Geometry";
import { inverseTriangulate } from "@lib/stereo";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { RollingVergenceTelemetry, StereoObservation, TargetExposure } from "../contract";
import { stripVerticalRangePx } from "../stereo-match";
import type { VisitJournal } from "./journal";
import type { PlannedVisit } from "./loop";
import { predictedVisitAngle } from "./prediction";
import { reach, type RollingField } from "./field";
import { DEFAULT_VERGENCE, type Target, type TargetRoster } from "./targets";

export type StereoProjection = {
  size: Size;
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
  if (left.width !== right.width || left.height !== right.height) return;
  const f = t.undistort.focal;
  const focal = (scale: number) => ({ x: f.x * scale, y: f.y * scale });
  return { size: left, focal: { L: focal(l), R: focal(r) }, homography: t.conv.A2H };
}

type Pair = { exposure: TargetExposure; turn: PlannedVisit; receivedMs: number };
type State = {
  revision: number;
  generation: number;
  pending: Pair[];
  telemetry: RollingVergenceTelemetry;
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
    for (const { id, revision, generation, location, enabled, eyes, autoVergence, distanceMm: manual } of roster.list()) {
      if (!enabled || !autoVergence || eyes !== "stereo") {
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
    const limit = Math.min(reach(this.field, "L", 0), reach(this.field, "R", Math.PI));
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
  }

  marker(exposure: TargetExposure, turn: PlannedVisit) {
    if (exposure.steered || exposure.id === this.pausedId) return;
    const state = this.states.get(exposure.id);
    if (!state || !this.projection || exposure.revision !== state.revision || !exposure.paired) return;
    state.pending.push({ exposure, turn, receivedMs: performance.now() });
    if (state.pending.length > 4) state.pending.shift();
  }

  observe(observation: StereoObservation) {
    const { id, revision, run, visit, marker, match } = observation;
    const state = this.states.get(id);
    if (!state || state.revision !== revision || !this.projection) return false;
    const i = state.pending.findIndex(({ exposure: e }) => e.run === run && e.visit === visit && e.marker === marker);
    if (i < 0) return false;
    const { turn, receivedMs } = state.pending[i];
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
        kind: "stereo-vergence", run, visit, marker, id, revision, match,
        verticalErrorPx, verticalErrorMrad, usedDistanceMm, distanceMm, reason,
      });
      return true;
    };
    const { minScore, response, maxStepMrad } = turn.target.vergence ?? DEFAULT_VERGENCE;
    const strip = turn.target.program.kind === "strip";
    if (!match || !(match.score >= minScore && match.score <= 1 &&
        Math.abs(match.dx) <= width * (strip ? .5 : .75) &&
        Math.abs(match.dy) <= (strip ? stripVerticalRangePx : 48))) return publish("Uncertain stereo match");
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
    // A broad strip match can carry a persistent vertical calibration residual.
    // Use that residual as confirmation evidence, not as a depth correction.
    if (!(Math.abs(verticalErrorMrad) < (strip ? 4 : 1))) return publish("Vertical mismatch");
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
    const prior = this.baseline / (state.telemetry.distanceMm ?? Infinity);
    const limit = maxStepMrad / 1000;
    const step = Math.max(-limit, Math.min(limit, response * (measured - prior)));
    const next = Math.max(0, prior + step);
    return publish(null, next > 0.00005 ? this.baseline / next : null);
  }
}
