// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A session's motion lease: acquired, kept calibrated for its triple across
// controller reconnects and invalidations, aimed whenever the calibration or
// the bound controller changes, and released with its pose links.
// spec: docs/spec/orchestration/controller.md#motion-session

import { loadMotionCalibration, type CalibratedTriple } from "./calibration.js";
import type { Calibration } from "core/Motion";
import { activeController, type Controller } from "./controller.js";
import { motionNode, type AcquireOptions, type MotionLease } from "./motion-node.js";
import { report } from "./diagnostics.js";
import type { Eye } from "@lib/eyes";

export interface LeaseCalibration {
  /** A calibration of this triple is on the lease. */
  readonly ready: boolean;
  /** Loads the calibration for a newly active controller or after it was
   *  invalidated, and aims at a bound controller not aimed at yet. */
  refresh(): void;
  dispose(): void;
}

export interface LeaseCalibrationOptions {
  /** Report scope. */
  owner: string;
  lease: MotionLease;
  triple: CalibratedTriple;
  /** Sends the session's current targets. */
  aim(): void;
  controller?: () => Controller | null;
  /** Session overrides applied to each loaded calibration. */
  adjust?: (calibration: Calibration) => Calibration;
}

export function keepLeaseCalibrated(opts: LeaseCalibrationOptions): LeaseCalibration {
  const { owner, lease, triple } = opts;
  const current = opts.controller ?? activeController;
  let loadedFor: Controller | null = null;
  let disposeLoaded: (() => void) | null = null;
  let ready = false;
  let loading = false;
  let aimedAt: Controller | null = null;
  let disposed = false;

  function aimAtBound(): void {
    const bound = motionNode().bound;
    if (!ready || loading || !bound?.connected || bound === aimedAt) return;
    aimedAt = bound;
    opts.aim();
  }

  async function load(controller: Controller): Promise<void> {
    disposeLoaded?.();
    disposeLoaded = null;
    loadedFor = controller;
    loading = true;
    try {
      const loaded = await loadMotionCalibration(triple, controller, () => {
        if (loadedFor === controller) loadedFor = null;
      });
      if (disposed || loadedFor !== controller) return loaded.dispose();
      loading = false;
      disposeLoaded = loaded.dispose;
      lease.setCalibration(opts.adjust?.(loaded.calibration) ?? loaded.calibration);
      ready = true;
      aimedAt = null;
      aimAtBound();
    } catch (error) {
      if (loadedFor === controller) loading = false;
      report(owner, `Mirror calibration unavailable: ${(error as Error)?.message ?? error}`);
    }
  }

  return {
    get ready() {
      return ready;
    },
    refresh() {
      if (disposed) return;
      const controller = current();
      if (controller && controller !== loadedFor) void load(controller);
      aimAtBound();
    },
    dispose() {
      disposed = true;
      ready = false;
      disposeLoaded?.();
      disposeLoaded = null;
      loadedFor = null;
    },
  };
}

/** How often a motion session looks for a new controller or a lost calibration. */
const REFRESH_MS = 33;

export interface MotionSessionOptions extends Omit<LeaseCalibrationOptions, "lease"> {
  from?: AcquireOptions["from"];
  /** Undistort pipes the lease's per-eye pose follows; unlinked before release. */
  poseLinks?: Partial<Record<Eye, string | null>>;
}

export interface MotionSession {
  readonly lease: MotionLease;
  /** A calibration of the triple is on the lease. */
  readonly calibrated: boolean;
  /** Resolves once calibrated; rejects "Mirror calibration unavailable" after `waitMs`. */
  ready(waitMs: number): Promise<void>;
  release(): Promise<void>;
}

/** Acquires both mirrors for `owner` and keeps them calibrated until `release`. */
export function openMotionLease(opts: MotionSessionOptions): MotionSession {
  const lease = motionNode().acquire(opts.owner, { from: opts.from });
  const unlinks = (["L", "R"] as const).flatMap(eye => {
    const pipe = opts.poseLinks?.[eye];
    return pipe ? [lease.linkPose(eye, pipe)] : [];
  });
  const calibration = keepLeaseCalibrated({ ...opts, lease });
  const timer = setInterval(() => calibration.refresh(), REFRESH_MS);
  calibration.refresh();
  let released: Promise<void> | null = null;
  return {
    lease,
    get calibrated() {
      return calibration.ready;
    },
    async ready(waitMs) {
      for (const deadline = performance.now() + waitMs; !calibration.ready && performance.now() < deadline;)
        await new Promise(resolve => setTimeout(resolve, REFRESH_MS));
      if (!calibration.ready) throw new Error("Mirror calibration unavailable");
    },
    release() {
      return released ??= (async () => {
        clearInterval(timer);
        calibration.dispose();
        for (const unlink of unlinks) unlink();
        await lease.release();
      })();
    },
  };
}

/** `openMotionLease` released by the activation scope's teardown. */
export function useMotionLease(scope: { defer(cleanup: () => void | Promise<void>): void },
                               opts: MotionSessionOptions): MotionSession {
  const session = openMotionLease(opts);
  scope.defer(() => session.release());
  return session;
}
