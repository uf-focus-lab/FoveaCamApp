// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Small, Vue-free primitives shared by the marker-calibration sessions (calibrate-
// extrinsic, -drift, -distortion): the L/C/R MarkerTracker triple, the detection overlay,
// onDetection wiring, teardown, and setTargetId retarget. A toolkit, not a session
// framework (fovea-pipeline.ts discipline) — each session still owns its own data /
// actuation / taps; these helpers only remove the boilerplate that could drift on marker
// id, detector dictionary, or fovea scale.
// spec: docs/spec/application/calibration.md#marker-calibration

import { MarkerDetector } from "core/Vision";
import type { Camera } from "core/Aravis";
import type { Point2d } from "core/Geometry";
import type { Disposer } from "./session-resources.js";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { MarkerTracker } from "./marker-tracker.js";

export type Role = "L" | "C" | "R";
export type Roles<T> = Record<Role, T>;
export type TargetIds = Roles<number>;

/** The subset of `MarkerTracker` these primitives touch — kept structural so
 *  the pure helpers unit-test against fakes without the native tracker. */
export interface Tracker {
  targetId: number;
  readonly target: { img_pts: Point2d[] } | null;
  onDetection(fn: () => void): () => void;
  stop(): void;
}

/** Live per-camera detection overlay (matched marker's corner list, or null)
 *  — the shared `DetectionView` shape across the three calibration contracts. */
export type DetectionView = { points: Point2d[] } | null;

const DETECTOR_DICT = "4X4_50";

/** Build the standard L/C/R marker-tracker triple on the declared `markerNodes`. `internal` toggles the
 *  fovea trackers' subpixel refinement (extrinsic/distortion want it; drift
 *  doesn't). Target ids come from the session's `targetId` state. */
export function createTrackerTriple(
  cameras: Roles<Camera>,
  targetIds: TargetIds,
  opts: { internal?: boolean } = {},
): Roles<MarkerTracker> {
  const detector = new MarkerDetector(DETECTOR_DICT);
  const internal = opts.internal ?? false;
  return {
    L: new MarkerTracker(nodeId.detect(cameras.L.serial), detector, targetIds.L, internal),
    C: new MarkerTracker(nodeId.detect(cameras.C.serial), detector, targetIds.C),
    R: new MarkerTracker(nodeId.detect(cameras.R.serial), detector, targetIds.R, internal),
  };
}

/** The detection overlay one tracker currently exposes. */
export function detectionView(t: Tracker): DetectionView {
  return t.target ? { points: t.target.img_pts } : null;
}

/** L/C/R detection overlays for the `detection` telemetry field. Sessions that
 *  publish extra fields (drift's `center_angle`, …) merge this into their own
 *  telemetry patch. */
export function detectionViews(trackers: Roles<Tracker>): Roles<DetectionView> {
  return {
    L: detectionView(trackers.L),
    C: detectionView(trackers.C),
    R: detectionView(trackers.R),
  };
}

/** Subscribe to each tracker's detection tick, pushing the unsubscribers onto
 *  `disposers`. `onCenter` overrides the wide (C) handler — calibrate-distortion
 *  routes it through its own angle recompute. */
export function bindDetections(
  trackers: Roles<Tracker>,
  disposers: { push(...disposers: Disposer[]): unknown },
  onDetection: () => void,
  onCenter: () => void = onDetection,
): void {
  disposers.push(trackers.L.onDetection(onDetection));
  disposers.push(trackers.C.onDetection(onCenter));
  disposers.push(trackers.R.onDetection(onDetection));
}

/** Stop all three trackers (idle teardown); returns `null` for the caller to
 *  reassign its triple handle. No-op when already cleared. */
export function stopTriple(trackers: Roles<Tracker> | null): null {
  if (trackers) for (const t of Object.values(trackers)) t.stop();
  return null;
}

/** Retarget one live tracker to a new marker id (the tracker-side half of a
 *  `setTargetId` command; the session still owns its typed `targetId` state). */
export function retarget(trackers: Roles<Tracker> | null, role: Role, id: number): void {
  if (trackers) trackers[role].targetId = id;
}
