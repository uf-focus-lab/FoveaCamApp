// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import type { MirrorLoop, MirrorPath, MirrorPaths } from "../contract";
import type { PlannedVisit } from "./loop";
import type { Eye } from "./rig";
import type { VisitProgram } from "@orchestrator/visit-controller";

// The uploaded table keeps a stopping tail in case no successor is committed.
export function throughExposure(visit: PlannedVisit): PlannedVisit {
  const { schedule, motion } = visit;
  const endUs = schedule.startUs + motion.handoff.tOffsetUs;
  return {
    ...visit,
    schedule: { ...schedule, endUs, exitUs: Math.max(0, schedule.exitUs + endUs - schedule.endUs) },
    motion: { ...motion, samples: motion.samples.filter(p => p.tOffsetUs <= motion.handoff.tOffsetUs) },
  };
}

function displaySamples(visit: PlannedVisit, edges: number[] = [], untilUs = Infinity) {
  // Keep the transfer, scan and brake boundaries even for dense tables.
  const { samples } = visit.motion;
  const { startUs, entryUs, endUs, exitUs } = visit.schedule;
  const last = endUs - startUs - exitUs;
  const stride = Math.ceil(samples.length / 96);
  return samples.filter(({ tOffsetUs }, i) => {
    if (tOffsetUs > untilUs) return false;
    if (tOffsetUs === visit.motion.handoff.tOffsetUs) return true;
    if (i % stride === 0 || i === samples.length - 1 || tOffsetUs === entryUs || tOffsetUs === last) return true;
    return edges.some(t => samples[i - 1].tOffsetUs < t && samples[i + 1].tOffsetUs > t);
  });
}

export function mirrorPaths(project: (eye: Eye, angles: Point2d[]) => Point2d[]) {
  const cache = new WeakMap<PlannedVisit, Partial<Record<Eye, MirrorPath>>>();
  return (visits: Iterable<PlannedVisit>): MirrorPaths => {
    const paths: MirrorPaths = { L: [], R: [] };
    for (const visit of visits) {
      let trace = cache.get(visit);
      if (!trace) {
        const { markers, startUs, endUs } = visit.schedule;
        const last = markers.at(-1)!;
        // An early splice advances the command interval seen by the shutter.
        const advanceUs = Math.max(0, last.tOffsetUs + last.pulseUs - (endUs - startUs));
        const windows = markers.map(({ tOffsetUs, pulseUs, cameras }) => ({
          openUs: Math.max(0, tOffsetUs - advanceUs), closeUs: tOffsetUs + pulseUs - advanceUs, cameras,
        }));
        const samples = displaySamples(visit, windows.flatMap(w => [w.openUs, w.closeUs]));
        trace = {};
        for (const { openUs, closeUs, cameras } of windows) {
          const open = samples.findIndex(p => p.tOffsetUs === openUs);
          const close = samples.findIndex(p => p.tOffsetUs === closeUs);
          for (const eye of cameras) {
            const side = eye === "L" ? "left" : "right";
            const points = project(eye, samples.map(p => p.angles[side]));
            trace[eye] = { id: visit.target.id, points, exposure: [open, close] };
          }
        }
        cache.set(visit, trace);
      }
      if (trace.L) paths.L.push(trace.L);
      if (trace.R) paths.R.push(trace.R);
    }
    return paths;
  };
}

type Pass = {
  visits: PlannedVisit[];
  exposures: MirrorLoop["exposures"];
  paths: (PlannedVisit | VisitProgram)[];
};

export class LoopMonitor {
  private active?: Pass;
  private complete?: Pass & { periodUs: number };
  private interruptedPass = 0;

  private firstStart?: { pass: number; atUs: number; scheduledUs: number; banked: boolean };
  private elapsedUs = 0;
  private skippedPass = 0;

  get rateHz() {
    return this.elapsedUs > 0 ? 1e6 / this.elapsedUs : null;
  }

  reset() {
    this.resetPlot();
    this.firstStart = undefined;
    this.elapsedUs = this.skippedPass = 0;
  }

  resetPlot(pass = 0) {
    this.interruptedPass = pass;
    this.active = this.complete = undefined;
  }

  skipPass(pass: number) {
    this.skippedPass = Math.max(this.skippedPass, pass);
    this.firstStart = undefined;
    this.elapsedUs = 0;
  }

  start(visit: PlannedVisit, atUs = visit.schedule.startUs, plot = true, banked = false, parallel?: VisitProgram) {
    const { pass } = visit;
    const last = this.firstStart;
    if (pass > this.skippedPass && pass !== last?.pass) {
      // A bank reports STARTED after retirement of the previous bank. Its
      // internal splices have only controller-scheduled start timestamps.
      const scheduledUs = visit.schedule.startUs;
      this.elapsedUs = 0;
      if (last && pass === last.pass + 1) {
        this.elapsedUs = banked || last.banked ? scheduledUs - last.scheduledUs : atUs - last.atUs;
      }
      this.firstStart = { pass, atUs, scheduledUs, banked };
    }
    if (!plot) this.resetPlot(pass);
    if (pass === this.interruptedPass) return;
    const active = this.active;
    const first = active?.visits[0];
    if (active && first && first.pass !== pass) {
      this.complete = pass === first.pass + 1
        ? { ...active, periodUs: visit.schedule.startUs - first.schedule.startUs } : undefined;
      this.active = undefined;
    }
    this.active ??= { visits: [], exposures: [], paths: [] };
    this.active.visits.push(visit);
    const path = parallel ?? visit;
    if (this.active.paths.at(-1) !== path) this.active.paths.push(path);
  }

  expose(visit: PlannedVisit, eye: Eye, edge: { riseUs: number; fallUs: number }) {
    const pass = this.active;
    if (!pass || !pass.visits.includes(visit)) return;
    const origin = pass.visits[0].schedule.startUs;
    pass.exposures.push({ id: visit.target.id, eye, startUs: edge.riseUs - origin, endUs: edge.fallUs - origin });
  }

  read(): MirrorLoop | null {
    if (!this.complete) return null;
    const { visits, periodUs, exposures, paths } = this.complete;
    const origin = visits[0].schedule.startUs;
    const strobeEdges = exposures.flatMap(({ startUs, endUs }) => [startUs % periodUs, endUs % periodUs]);
    const samples = paths.flatMap((visit, i) => {
      const offset = visit.schedule.startUs - origin;
      const edges = strobeEdges.map(t => t - offset);
      const next = paths[i + 1];
      const endUs = next ? next.schedule.startUs - origin - 1 : periodUs;
      const points = "target" in visit
        ? displaySamples(visit, edges, endUs - offset)
        : visit.motion.samples.filter(p => p.tOffsetUs <= endUs - offset);
      return points.map(p => ({ t: p.tOffsetUs + offset, L: p.left, R: p.right }));
    });
    const last = samples.at(-1)!;
    if (last.t < periodUs) samples.push({ ...last, t: periodUs });
    return { periodUs, samples, exposures };
  }
}
