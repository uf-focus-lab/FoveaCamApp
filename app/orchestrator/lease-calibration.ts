// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A triple's motion calibration kept on a session's lease across controller
// reconnects and invalidations, with the session's targets re-sent whenever
// the calibration or the bound controller changes.
// spec: docs/spec/orchestration/controller.md#lease-calibration

import { loadMotionCalibration, type CalibratedTriple } from "./calibration.js";
import type { Calibration } from "core/Motion";
import { activeController, type Controller } from "./controller.js";
import { motionNode, type MotionLease } from "./motion-node.js";
import { report } from "./diagnostics.js";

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
