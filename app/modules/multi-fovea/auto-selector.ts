// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Size } from "core/Geometry";
import type { AutoDetection } from "./auto-detect";
import type { RollingTrackTelemetry } from "./contract";
import { inField, type RollingField } from "./planner/field";
import { DEFAULT_ROLLING_SCAN, rigTargets, ROLLING_LIMITS, type RollingScanDefault, type RollingScanDefaults } from "./planner/defaults";
import type { TargetDefinition } from "./planner/targets";
import { centerOf, centeredBox, monoEye, trackAim, widePoint } from "./rolling-view";
import { angularAxis } from "./strip-axis";

type Context = {
  frame: Size;
  field: RollingField;
  tracks: RollingTrackTelemetry[];
  reseed: (id: string) => void;
  stereo: boolean;
  baseHz: number;
  defaults?: RollingScanDefaults | null;
};

export function autoScanAmplitude(template: RollingScanDefault, hz: number, clipped = false) {
  if (template.slewAmplitudeHz !== undefined && template.opticalAmplitude !== undefined) {
    const budget = clipped ? template.clippedSlewAmplitudeHz ?? template.slewAmplitudeHz : template.slewAmplitudeHz;
    const slewAmplitude = Math.floor(budget * 100 / hz) / 100;
    return Math.max(.01, Math.min(template.opticalAmplitude, slewAmplitude));
  }
  if (hz <= template.scan_hz) return template.scan_amp;
  return Math.max(.01, Math.floor(template.scan_amp * template.scan_hz / hz * 100) / 100);
}

export function autoTargetAmplitude(template: RollingScanDefault, hz: number, eyes: TargetDefinition["eyes"],
                                    field?: RollingField | null, aim?: Point2d | null) {
  const amplitude = autoScanAmplitude(template, hz);
  if (!field || !aim || template.clippedSlewAmplitudeHz === undefined) return amplitude;
  // A circumscribed octagon bounds both circular and linear sweeps.
  const radius = amplitude * Math.PI / (180 * Math.cos(Math.PI / 8));
  for (let i = 0; i < 8; i++) {
    const phase = i * Math.PI / 4;
    const point = { x: aim.x + radius * Math.cos(phase), y: aim.y + radius * Math.sin(phase) };
    if (!inField(field, eyes, point)) return autoScanAmplitude(template, hz, true);
  }
  return amplitude;
}

export function amplitudeAtHigherRate(profile: { scan_amp: number; scan_hz: number }, hz: number,
                                      stationaryLimit: number | undefined, fallback: typeof profile = DEFAULT_ROLLING_SCAN) {
  // Leave room for the transfer into the sweep and braking after it.
  const bound = stationaryLimit === undefined ? fallback : { scan_amp: 0.9 * stationaryLimit, scan_hz: profile.scan_hz };
  return Math.min(profile.scan_amp, autoScanAmplitude(bound, hz));
}

function distance(target: TargetDefinition, d: AutoDetection, { tracks, field }: Context) {
  if (target.program.kind !== d.kind) return Infinity;
  const { location } = target;
  const point = location.kind === "fixed" ? widePoint(location.angle, field)
    : centerOf(tracks.find(track => track.id === target.id)?.bbox ?? location.roi);
  return Math.hypot(point.x - d.x, point.y - d.y);
}

export class AutoSelector {
  private readonly unbound = new Map<string, number>();
  private readonly matches = new Map<number, { id: string; retryAt: number }>();

  tune(target: TargetDefinition, baseHz: number, defaults?: RollingScanDefaults | null,
       field?: RollingField | null, aim?: Point2d | null) {
    const { program } = target;
    if (!target.autoSelected || program.kind === "object") return;
    const { profile } = program;
    const template = defaults?.[target.eyes][program.kind] ?? DEFAULT_ROLLING_SCAN;
    if (!target.frequencyOverride) {
      if (target.amplitudeOverride && baseHz > profile.scan_hz)
        profile.scan_amp = amplitudeAtHigherRate(profile, baseHz, undefined, template);
      profile.scan_hz = baseHz;
    }
    if (!target.amplitudeOverride)
      profile.scan_amp = autoTargetAmplitude(template, profile.scan_hz, target.eyes, field, aim);
  }

  resetBindings() {
    this.matches.clear();
    this.unbound.clear();
  }

  clear(targets: TargetDefinition[]) {
    this.resetBindings();
    for (let i = targets.length - 1; i >= 0; i--) {
      if (targets[i].autoSelected) targets.splice(i, 1);
    }
  }

  update(targets: TargetDefinition[], found: AutoDetection[], ctx: Context) {
    const { tracks, field, frame } = ctx;
    const managed = new Set(targets.filter(t => t.autoSelected).map(t => t.id));
    for (const id of this.unbound.keys()) if (!managed.has(id)) this.unbound.delete(id);
    for (const [key, match] of this.matches) {
      if (managed.delete(match.id)) {
        const i = targets.findIndex(t => t.id === match.id);
        if (found.some(d => d.id === key && d.kind === targets[i].program.kind)) continue;
        targets.splice(i, 1);
      }
      this.matches.delete(key);
    }

    // Reconnect an adopted roster to this worker's local detection IDs.
    for (const id of managed) {
      const i = targets.findIndex(t => t.id === id);
      const candidates = found.filter(d => !d.missed && !this.matches.has(d.id));
      const nearest = candidates.sort((a, b) => distance(targets[i], a, ctx) - distance(targets[i], b, ctx))[0];
      if (nearest && distance(targets[i], nearest, ctx) < 24) {
        this.matches.set(nearest.id, { id, retryAt: 0 });
        this.unbound.delete(id);
      } else {
        const missed = (this.unbound.get(id) ?? 0) + 1;
        if (missed < 5) this.unbound.set(id, missed);
        else {
          this.unbound.delete(id);
          targets.splice(i, 1);
        }
      }
    }

    for (const d of found) {
      if (d.missed) continue;
      const match = this.matches.get(d.id);
      const angle = angularAxis(d.angleDeg * Math.PI / 180, d, field);
      const edge = d.kind === "strip" ? 96 : 48;
      const roi = centeredBox(d, { width: edge, height: edge }, frame);
      if (match) {
        const target = targets.find(t => t.id === match.id)!;
        const { location } = target;
        const track = tracks.find(t => t.id === target.id);
        if (location.kind === "track" && track && track.status !== "seeding" && performance.now() >= match.retryAt) {
          const point = track.bbox && centerOf(track.bbox);
          if (track.status === "lost" || (point && Math.hypot(point.x - d.x, point.y - d.y) > 12)) {
            if (location.roi.x === roi.x && location.roi.y === roi.y) ctx.reseed(target.id);
            else location.roi = roi;
            match.retryAt = performance.now() + 500;
          }
        }
        continue;
      }
      if (targets.length >= ROLLING_LIMITS.maxTargets) continue;
      const aim = trackAim(d, { x: 0, y: 0 }, field);
      if (!inField(field, ctx.stereo ? "stereo" : "either", aim)) continue;
      if (targets.some(t => distance(t, d, ctx) < 12)) continue;
      const target = rigTargets().find(t => t.program.kind === d.kind)!;
      target.id = crypto.randomUUID();
      target.autoSelected = true;
      target.location = { kind: "track", kernel: d.kind === "strip" ? "strip" : "kcf",
        roi, aimOffset: { x: 0, y: 0 }, maxAgeUs: 150_000, maxSpeedRadS: ROLLING_LIMITS.maxSpeedRadS };
      target.eyes = ctx.stereo ? "stereo" : monoEye(target, targets, field, aim);
      if (ctx.stereo && d.kind === "strip") target.autoVergence = true;
      if (!ctx.stereo) target.autoEye = true;
      const { program } = target;
      if (program.kind === "object") continue;
      if (program.kind === "strip") program.profile.scan_axis_deg = Math.round(angle * 2) / 2;
      this.tune(target, ctx.baseHz, ctx.defaults, field, aim);
      targets.push(target);
      this.matches.set(d.id, { id: target.id, retryAt: 0 });
    }
  }
}
