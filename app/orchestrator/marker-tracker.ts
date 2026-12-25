// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Marker tracker shared by calibrate-extrinsic/-distortion/-drift: one marker of a
// native `marker` node, refined for the solvers and shown. It moves no mirror.
// spec: docs/spec/application/calibration.md#marker-tracker

import {
  MarkerDetector,
  cornerSubPix,
  findHomographyAsync,
  gaussianAsync,
  markers,
  projectHomography,
  type MarkerDetectResult,
  type MarkerDetectResults,
} from "core/Vision";
import type { Frame } from "core/Aravis";
import type { Point2d, Point3d } from "core/Geometry";
import { avg } from "@lib/util/math";
import { bilinearInterpolate, CORNER_OBJ_POINTS, getInternalObjectPoints } from "@lib/marker";
import abortableNext from "@lib/abortable.next";
import { report } from "./diagnostics.js";

export type TrackerRecord = { img_pts: Point2d[]; obj_pts: Point3d[] };
export type TrackerTarget = MarkerDetectResult & TrackerRecord;
type CenterAbsolute = { x: number; y: number; width: number; height: number };

/** Tracks one marker (by id) of one camera's detector, with subpixel
 *  homography refinement for its 4 outer + N internal corners. */
export class MarkerTracker {
  targetId: number;
  private lostCount = 0;
  /** First-failure latch for the fitSubPix degradation report (per tracker). */
  private fitFailed = false;
  private _target: TrackerTarget | null = null;
  private _detectedAtNs: bigint | null = null;
  private _otherTargets: MarkerDetectResult[] = [];
  // Implicit per-yield ref, released when superseded or on `stop()` — same
  // bookkeeping as calibrate-intrinsic's `latestMarker` (see that file's
  // `capture()` comment for the full accounting). A caller wanting to retain
  // a specific tick's frame past that point must `.ref()` it themselves.
  private lastFrame: Frame | null = null;
  private task: ReturnType<typeof abortableNext> | null = null;
  private readonly listeners = new Set<() => void>();

  get target(): TrackerTarget | null {
    return this._target;
  }
  /** Middle of the exposure `target` was found in; null when the frame has no such time. */
  get detectedAtNs(): bigint | null {
    return this._detectedAtNs;
  }
  get otherTargets(): readonly MarkerDetectResult[] {
    return this._otherTargets;
  }
  /** The frame the current `target`/`otherTargets` were detected in — valid
   *  until the next detection tick or `stop()`; `.ref()` to retain longer. */
  get frame(): Frame | null {
    return this.lastFrame;
  }
  get centerRelative(): Point2d | null {
    const t = this._target;
    if (!t) return null;
    const { width, height } = t;
    return { x: avg(t.map((p) => p.x)) / width - 0.5, y: avg(t.map((p) => p.y)) / height - 0.5 };
  }
  get centerAbsolute(): CenterAbsolute | null {
    const t = this._target;
    if (!t) return null;
    const { width, height } = t;
    return { x: avg(t.map((p) => p.x)), y: avg(t.map((p) => p.y)), width, height };
  }

  /** Fires after every detection tick (matched or not) — mirrors the
   *  original's `"detection"` DOM event. */
  onDetection(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  constructor(
    /** The camera's `marker` node, which outlives the tracker. */
    private readonly node: string,
    private readonly detector: MarkerDetector,
    targetId = 0,
    private readonly internal = false,
  ) {
    this.targetId = targetId;
    this.start();
  }

  private async fitSubPix(
    frame: Frame,
    result: MarkerDetectResult,
    iterations = 3,
  ): Promise<TrackerTarget> {
    const obj_pts = [...CORNER_OBJ_POINTS];
    if (this.internal)
      for (const { x, y } of getInternalObjectPoints(this.detector.pattern(result.id)))
        obj_pts.push({ x, y, z: 0.0 });
    let img_pts = bilinearInterpolate(result, obj_pts);
    if (this.internal) {
      // The blur feeds ONLY this internal refinement branch. The full-frame
      // blur and the up-to-3× RANSAC fits below run on the AsyncTask worker
      // (gaussianAsync/findHomographyAsync), leaving only O(points) JS
      // arithmetic on the orchestrator loop. (`gray` is the view's OWNED copy
      // on the electron/cage build, so the async blur never reads freed frame
      // memory.)
      const gray = await frame.view("Mono8");
      const blurred = await gaussianAsync(gray, 11, 2.0);
      const [rows, cols] = blurred.shape;
      // Projected interior points EXTRAPOLATE and can land outside the
      // frame for an edge/tilted marker; cv::cornerSubPix ASSERTS on any
      // out-of-rect point. Refine only the in-bounds subset, keep raw
      // projections for the
      // rest, and fit the next H from the refined pairs alone (exact-fit
      // extrapolations would only anchor the fit to its previous estimate).
      let fitObj = obj_pts;
      let fitImg = img_pts;
      for (let i = 0; i < iterations; i++) {
        const H = await findHomographyAsync(fitObj, fitImg);
        const proj = projectHomography(H, obj_pts);
        const inb: number[] = [];
        for (let j = 0; j < proj.length; j++) {
          const p = proj[j]!;
          if (p.x >= 0 && p.x <= cols - 1 && p.y >= 0 && p.y <= rows - 1)
            inb.push(j);
        }
        // findHomography needs >= 4 correspondences; fewer usable points
        // means the marker is leaving the frame — keep the current fit.
        if (inb.length < 4) break;
        const refined = await cornerSubPix(
          blurred,
          inb.map((j) => proj[j]!),
        );
        img_pts = proj.slice();
        inb.forEach((j, k) => (img_pts[j] = refined[k]!));
        fitObj = inb.map((j) => obj_pts[j]!);
        fitImg = refined;
      }
    }
    return Object.assign(img_pts.slice(0, 4), {
      id: result.id,
      width: result.width,
      height: result.height,
      img_pts,
      obj_pts,
    }) as TrackerTarget;
  }

  private async handleDetections(detections: MarkerDetectResults): Promise<void> {
    let target: TrackerTarget | null = null;
    const others: MarkerDetectResult[] = [];
    for (const d of detections) {
      if (target === null && d.id === this.targetId) {
        // A refinement failure must DEGRADE, not kill the tracker loop:
        // treat it as a lost tick; surface the first failure per tracker.
        try {
          target = await this.fitSubPix(detections.frame, d);
        } catch (e) {
          if (!this.fitFailed) {
            this.fitFailed = true;
            report(
              "marker-tracker",
              `subpix refinement failed (degrading to detection corners): ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          }
        }
      } else others.push(d);
    }
    if (target !== null) {
      this._target = target;
      this._detectedAtNs = detections.frame.exposureMidpoint;
      this.lostCount = 0;
    } else {
      this.lostCount++;
      if (this.lostCount >= 5) this._target = null;
    }
    this._otherTargets = others;
  }

  private start(): void {
    const stream = markers(this.node);
    this.task = abortableNext(async (ctx) => {
      for (const detections of ctx.iter(stream)) {
        if (!detections) {
          await new Promise((r) => setTimeout(r, 0));
          continue;
        }
        if (this.lastFrame && this.lastFrame !== detections.frame) this.lastFrame.release();
        this.lastFrame = detections.frame;
        await this.handleDetections(detections);
        for (const fn of this.listeners) fn();
      }
    });
    // Same expected-vs-real-error split as calibrate-intrinsic's marker task
    // — `ctx.iter()` throws `AbortedError` cooperatively on `.abort()`.
    this.task.catch((e) => {
      if (e instanceof abortableNext.AbortedError) return;
      report("marker-tracker", e instanceof Error ? e.message : String(e));
    });
  }

  stop(): void {
    this.task?.abort();
    this.task = null;
    this.lastFrame?.release();
    this.lastFrame = null;
  }
}
