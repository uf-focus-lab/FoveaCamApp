// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Rect, Size } from "core/Geometry";
import type { RollingTrackTelemetry } from "../contract";
import type { MultiTrackResult, ResolvedTrackingKernel, TrackingKernel } from "core/Tracker";
import type { NativeTrackSource } from "@orchestrator/motion-node";
import { TargetPredictor, type Estimate } from "./prediction";
import { ROLLING_LIMITS } from "./defaults";
import type { Target, TargetDefinition, TargetRoster } from "./targets";
import { angularAxis } from "../strip-axis";
import { inField, type RollingField } from "./field";
import { nsToUs } from "@lib/util/time";

export type TrackFeedParams = {
  /** The wide clock is calibrated: samples carry host time. */
  live: boolean;
  offset: Point2d;
  distanceMm: number | null;
  maxAgeUs: number;
  /** A faster angular step is rejected until the age limit passes. */
  maxSpeedRadS: number;
};

/** A native filter fed by one armed target's tracker results; its samples
 *  feed a planner track with no JS per result. */
export interface TrackFeed {
  readonly source: NativeTrackSource;
  set(params: TrackFeedParams): void;
  release(): void;
}

export interface WideSource {
  field?: RollingField;
  size: Size;
  arm(key: string, roi: Rect, kernel: TrackingKernel, fitStripAxis?: boolean): void;
  disarm(key: string): void;
  /** A feed of the results armed under `key`; a gap over `maxGapUs` re-seeds it. */
  feed(key: string, maxGapUs: number): TrackFeed;
  toAngle(point: Point2d): Point2d;
}

/** Links a target's feed to its planner track; returns the unlink. */
export type AttachTrack = (target: Target, source: NativeTrackSource) => () => void;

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
  feed: TrackFeed;
  detach: () => void;
  params?: string;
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
  private clockIssue: string | null = "Wide clock unavailable";

  constructor(
    private readonly wide: WideSource,
    private readonly roster: TargetRoster,
    private readonly predictor: TargetPredictor,
    private readonly attach: AttachTrack,
    private readonly feedParams: (target: Target) => Omit<TrackFeedParams, "live">,
    /** A measurement changed the target's estimate. */
    private readonly updated: (target: Target, estimate: Estimate | undefined) => void = () => {},
  ) {}

  sync(pausedId?: string) {
    for (const [id, slot] of this.slots) {
      const target = this.roster.get(id);
      if (id === pausedId || !target?.enabled || target.location.kind !== "track" || target.generation !== slot.generation)
        this.remove(id, slot);
      else if ((target.program.kind === "strip") !== slot.fitStripAxis) this.rearm(target, slot);
    }
    for (const target of this.roster.list()) {
      const { id, enabled, location } = target;
      if (id === pausedId || !enabled || location.kind !== "track" || this.slots.has(id)) continue;
      this.arm(target, location.roi);
    }
    this.refresh();
  }

  private arm(target: Target, roi: Rect, from?: Slot) {
    if (target.location.kind !== "track") return;
    // Native batches can arrive after rearming the same target or restarting a tour.
    const key = "rolling/" + ++seed;
    const fitStripAxis = target.program.kind === "strip";
    const feed = this.wide.feed(key, target.location.maxAgeUs);
    const slot: Slot = { key, generation: target.generation, feed, detach: () => {}, fitStripAxis, bbox: from?.bbox ?? null,
      reason: from?.reason ?? null, wideNs: from?.wideNs, sampleNs: from?.sampleNs };
    this.slots.set(target.id, slot);
    slot.detach = this.attach(target, feed.source);
    this.wide.arm(key, roi, target.location.kernel ?? "auto", fitStripAxis);
  }

  /** A new tracker fit for the same seed: the planner track and the estimate
   *  stay, so the running tour keeps flying the target meanwhile. */
  private rearm(target: Target, slot: Slot) {
    if (target.location.kind !== "track") return;
    this.arm(target, slot.bbox ?? target.location.roi, slot);
    slot.feed.release();
    this.wide.disarm(slot.key);
  }

  /** Re-sends each feed's parameters that changed, or only `id`'s. */
  refresh(id?: string) {
    for (const [slotId, slot] of this.slots) {
      if (id !== undefined && slotId !== id) continue;
      const target = this.roster.get(slotId);
      if (!target) continue;
      const params = { live: !this.clockIssue, ...this.feedParams(target) };
      const key = JSON.stringify(params);
      if (key === slot.params) continue;
      slot.params = key;
      slot.feed.set(params);
    }
  }

  private remove(id: string, slot: Slot) {
    slot.detach();
    slot.feed.release();
    this.wide.disarm(slot.key);
    this.predictor.remove(id);
    this.slots.delete(id);
  }

  dispose() {
    for (const [id, slot] of this.slots) this.remove(id, slot);
  }

  /** `batch.deviceTimestamp` is the wide frame's host time; null when the
   *  wide camera clock is not calibrated. */
  observe(batch: MultiTrackResult, clockIssue: string | null) {
    const wideNs = batch.deviceTimestamp;
    // A single missing timestamp leaves the last estimate usable until its age limit.
    if (clockIssue === "Wide frame timestamp missing") return;
    if (clockIssue !== this.clockIssue) {
      this.clockIssue = clockIssue;
      this.refresh();
    }
    for (const [id, slot] of this.slots) {
      const row = batch.targets.find(t => t.id === slot.key);
      if (!row || (wideNs && slot.wideNs && wideNs <= slot.wideNs)) continue;
      const target = this.roster.get(id)!;
      const box = row.ok && row.bbox.width > 0 && row.bbox.height > 0 ? row.bbox : null;
      if (target.location.kind !== "track") continue;
      if (clockIssue || !wideNs) {
        slot.reason = clockIssue ?? "Wide clock unavailable";
        this.predictor.remove(id);
        this.updated(target, undefined);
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
          generation: target.generation, atUs: nsToUs(wideNs),
          center, stripAxisDeg, stripLengthRad, noiseRad,
          // KCF echoes its seed on the first frame. A strip already has a measured center.
          status: !box ? "lost" : first && row.kernel !== "strip" ? "seeded" : "tracked",
        })) continue;
        const accepted = this.predictor.snapshot(target);
        slot.reason = !box ? "Tracking lost" : accepted?.status === "lost" ? "Tracking speed exceeded" : null;
        this.updated(target, accepted);
      }
      slot.kernel = row.kernel;
      slot.bbox = box;
      slot.wideNs = wideNs;
      slot.sampleNs = box && !clockIssue ? wideNs : undefined;
    }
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
