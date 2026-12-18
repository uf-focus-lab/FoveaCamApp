// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Rect, Size } from "core/Geometry";
import type { RollingTrackTelemetry } from "../contract";
import type { MultiTrackResult, ResolvedTrackingKernel, TrackingKernel } from "core/Tracker";
import type { VisitJournal } from "./journal";
import { TargetPredictor } from "./prediction";
import { ROLLING_LIMITS } from "./defaults";
import type { TargetDefinition, TargetRoster } from "./targets";
import { angularAxis } from "../strip-axis";
import { inField, type RollingField } from "./field";

export type WideTrackStamp = { atUs: number; generatedAtUs?: number; offsetNs: bigint };

export interface WideSource {
  clockReady?(): boolean;
  field?: RollingField;
  size: Size;
  arm(key: string, roi: Rect, kernel: TrackingKernel, fitStripAxis?: boolean): void;
  disarm(key: string): void;
  toAngle(point: Point2d): Point2d;
}

export function checkTrack(location: Extract<TargetDefinition["location"], { kind: "track" }>, wide?: WideSource) {
  if (!wide) throw new Error("Moving targets require a calibrated wide camera");
  const { minRoi, maxRoi, maxOffsetMrad, maxAgeUs, maxSpeedRadS } = ROLLING_LIMITS;
  const { x, y, width, height } = location.roi;
  if (![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || x + width > wide.size.width || y + height > wide.size.height ||
      Math.min(width, height) < minRoi || Math.max(width, height) > maxRoi)
    throw new Error(`Select a ${minRoi}–${maxRoi} px region inside the wide frame`);
  if (Math.max(Math.abs(location.aimOffset.x), Math.abs(location.aimOffset.y)) > maxOffsetMrad / 1000)
    throw new Error(`Tracking offset exceeds ±${maxOffsetMrad} mrad`);
  if (location.maxAgeUs < 1_000 || location.maxAgeUs > maxAgeUs || location.maxSpeedRadS > maxSpeedRadS)
    throw new Error("Tracking age or speed outside live limits");
}

type Slot = {
  key: string;
  generation: number;
  kernel?: ResolvedTrackingKernel;
  bbox: Rect | null;
  fitStripAxis: boolean;
  wideNs?: bigint;
  sampleNs?: bigint;
  reason: string | null;
};

let seed = 0;

export class RollingTracks {
  private readonly slots = new Map<string, Slot>();

  constructor(
    private readonly wide: WideSource,
    private readonly roster: TargetRoster,
    private readonly predictor: TargetPredictor,
    private readonly journal: VisitJournal,
  ) {}

  sync(pausedId?: string) {
    for (const [id, slot] of this.slots) {
      const target = this.roster.get(id);
      if (id === pausedId || !target?.enabled || target.location.kind !== "track" || target.generation !== slot.generation ||
          (target.program.kind === "strip") !== slot.fitStripAxis)
        this.remove(id, slot);
    }
    for (const { id, enabled, location, generation, program } of this.roster.list()) {
      if (id === pausedId || !enabled || location.kind !== "track" || this.slots.has(id)) continue;
      // Native batches can arrive after rearming the same target or restarting a tour.
      const key = "rolling/" + ++seed;
      const fitStripAxis = program.kind === "strip";
      this.wide.arm(key, location.roi, location.kernel ?? "auto", fitStripAxis);
      this.slots.set(id, { key, generation, fitStripAxis, bbox: null, reason: null });
      if (this.journal.active) this.journal.event({
        kind: "wide-track-arm", id, generation, key, roi: location.roi,
        kernel: location.kernel ?? "auto", fitStripAxis,
      });
    }
  }

  private remove(id: string, slot: Slot) {
    this.wide.disarm(slot.key);
    this.predictor.remove(id);
    this.slots.delete(id);
    if (this.journal.active) this.journal.event({
      kind: "wide-track-disarm", id, generation: slot.generation, key: slot.key,
    });
  }

  dispose() {
    for (const [id, slot] of this.slots) this.remove(id, slot);
  }

  observe(batch: MultiTrackResult, stamp: WideTrackStamp | null, clockIssue?: string | null) {
    const wideNs = batch.deviceTimestamp;
    const slots = this.journal.active
      ? Array.from(this.slots, ([id, { key, generation }]) => ({ id, key, generation }))
      : undefined;
    // An unstamped frame cannot update the model. A single missing timestamp
    // can leave the last measured state usable until its existing age limit.
    if (clockIssue === "Wide frame timestamp missing") {
      if (slots) this.journal.event({
        kind: "wide-clock-unavailable", wideSeq: batch.seq, wideNs, reason: clockIssue,
        sourceRows: batch.targets, slots,
      });
      return;
    }
    const observations = [];
    for (const [id, slot] of this.slots) {
      const row = batch.targets.find(t => t.id === slot.key);
      if (!row || (wideNs && slot.wideNs && wideNs <= slot.wideNs)) continue;
      const target = this.roster.get(id)!;
      const box = row.ok && row.bbox.width > 0 && row.bbox.height > 0 ? row.bbox : null;
      if (target.location.kind !== "track") continue;
      if (!stamp || !wideNs) {
        slot.reason = clockIssue ?? "Wide clock unavailable";
        this.predictor.remove(id);
      } else {
        const first = !slot.sampleNs || Number(wideNs - slot.sampleNs) > target.location.maxAgeUs * 1000;
        const pixel = box && { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const center = pixel && this.wide.toAngle(pixel);
        const right = pixel && this.wide.toAngle({ x: pixel.x + 1, y: pixel.y });
        const down = pixel && this.wide.toAngle({ x: pixel.x, y: pixel.y + 1 });
        const noiseRad = center && right && down ? Math.max(
          Math.hypot(right.x - center.x, right.y - center.y), Math.hypot(down.x - center.x, down.y - center.y),
        ) : undefined;
        const axis = row.stripAxisRad;
        const stripAxisDeg = pixel && this.wide.field && axis !== undefined
          ? angularAxis(axis, pixel, this.wide.field) : undefined;
        const halfLength = (row.stripLengthPx ?? 0) / 2;
        let stripLengthRad: number | undefined;
        if (pixel && axis !== undefined && halfLength > 0) {
          const dx = halfLength * Math.cos(axis), dy = halfLength * Math.sin(axis);
          const a = this.wide.toAngle({ x: pixel.x - dx, y: pixel.y - dy });
          const b = this.wide.toAngle({ x: pixel.x + dx, y: pixel.y + dy });
          stripLengthRad = Math.hypot(b.x - a.x, b.y - a.y);
        }
        if (!this.predictor.observe(target, {
          generation: target.generation, atUs: stamp.atUs, sourceUs: Number(wideNs / 1_000n),
          center, stripAxisDeg, stripLengthRad, generatedAtUs: stamp.generatedAtUs, noiseRad, frameId: "C:" + wideNs,
          // KCF echoes its seed on the first frame. A strip already has a measured center.
          status: !box ? "lost" : first && row.kernel !== "strip" ? "seeded" : "tracked",
        })) continue;
        const accepted = this.predictor.snapshot(target);
        slot.reason = !box ? "Tracking lost" : accepted?.status === "lost" ? "Tracking speed exceeded" : null;
      }
      slot.kernel = row.kernel;
      slot.bbox = box;
      slot.wideNs = wideNs;
      slot.sampleNs = box && stamp ? wideNs : undefined;
      if (this.journal.active) observations.push({
        id, revision: target.revision, generation: target.generation, bbox: box,
        kernel: row.kernel, updateMs: row.updateMs, reason: slot.reason, estimate: this.predictor.snapshot(target),
      });
    }
    if (slots) this.journal.event({
      kind: "wide-track", wideSeq: batch.seq, wideNs, stamp, clockIssue,
      sourceRows: batch.targets, slots, observations,
    });
  }

  telemetry(nowNs: bigint): RollingTrackTelemetry[] {
    const result: RollingTrackTelemetry[] = [];
    for (const [id, slot] of this.slots) {
      const target = this.roster.get(id)!;
      if (target.location.kind !== "track") continue;
      const estimate = this.predictor.snapshot(target);
      const ageMs = slot.wideNs ? Number(nowNs - slot.wideNs) / 1e6 : null;
      let status: RollingTrackTelemetry["status"] = "tracking";
      let reason = slot.reason;
      let angle: Point2d | null = null;
      if (reason) status = "lost";
      else if (ageMs !== null && ageMs * 1000 > target.location.maxAgeUs) {
        status = "stale";
        reason = "Wide frame expired";
      } else if (!estimate?.center) status = "seeding";
      else {
        const { aimOffset } = target.location;
        angle = { x: estimate.center.x + aimOffset.x, y: estimate.center.y + aimOffset.y };
        if (this.wide.field && !inField(this.wide.field, target.eyes, angle)) {
          status = "outside";
          reason = "Aim outside rolling region";
        }
      }
      result.push({ id, status, kernel: slot.kernel, bbox: slot.bbox, angle, ageMs, reason });
    }
    return result;
  }
}
