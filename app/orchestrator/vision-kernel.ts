// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Vision-kernel seam: the session-agnostic vision worker owns SHM I/O + framing +
// transport and dispatches each session's pixel work to a VisionKernel by params.kind.
// Kernels run INSIDE the worker thread — they may use core/Vision + core/Tracker
// synchronously (single-threaded loop, no busy-drop dance); the worker converts their
// output Mats into transferred buffers.
// spec: docs/spec/orchestration/vision.md#vision-worker

import type { Mat } from "core/Vision";
import type { Role } from "./vision-worker-protocol.js";
import type { RasterRange } from "./pixel-raster.js";

/** One freshly-read frame handed to a kernel. `mat` is a worker-owned buffer,
 *  valid for the duration of the `process` call only (the worker reuses the
 *  per-role read buffer next tick) — a kernel that retains pixels past the call
 *  must copy (`cvtColor` and friends already allocate fresh output). */
export type KernelFrame = {
  mat: Mat<Uint8Array>;
  seq: number;
  seqExact?: string;
  deviceTimestampExact?: string;
  systemTimestampExact?: string;
  /** Frame-bound crop origin in the parent stream (v4, fovea pipes — where
   *  this crop sits in the full frame); 0/0 for uncropped inputs. */
  originX?: number;
  originY?: number;
  deviceTimestamp?: number;
  /** Exact extrema when optical ingress already reduced the image to one channel. */
  pixelRange?: RasterRange;
};

/** The frames new since the kernel's last `process` (a role is absent when its
 *  pipe produced no new frame this tick). */
export type FrameSet = Partial<Record<Role, KernelFrame>>;

/** A derived frame a kernel wants published — the worker copies `mat` into a
 *  fresh transferable `ArrayBuffer` before posting (transfer neuters it). */
export type KernelFrameOut = { name: string; mat: Mat<Uint8Array> };

/** A kernel's output for one tick: scalar `values` (fed to actuation/telemetry
 *  on main) + derived frames. `null` ⇒ nothing to post this tick. */
export type KernelOutput = {
  values: Record<string, unknown>;
  frames: KernelFrameOut[];
} | null;

export interface VisionKernel {
  /** Process whatever frames arrived this tick; return output to post or null.
   *  May be async — core/Vision ops (`resize`/`matchTemplate`) offload to the
   *  native threadpool and resolve on the worker loop; the worker awaits this
   *  sequentially, so a step is naturally non-reentrant (no busy-drop needed). */
  process(frames: FrameSet): KernelOutput | Promise<KernelOutput>;
  /** Apply a live param update from main (homographies, tuning, target…). */
  setParams(params: Record<string, unknown>): void;
  /** Release any native resources (trackers). */
  dispose(): void;
}

/** Kernel factory, selected by `params.kind` in the worker. */
export type KernelFactory = (params: Record<string, unknown>) => VisionKernel;
