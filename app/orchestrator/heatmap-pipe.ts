// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// General-purpose session-owned HEATMAP node: a native chained brick (HeatmapStream)
// that colormaps a 1-channel source pipe (CV_32F or CV_8U — the stereo disparity map
// is the flagship input) to an RGBA8 pipe (COLORMAP_TURBO). Normalization reactive
// (explicit {min,max} or per-frame auto). On-demand: its tap keeps the upstream SGBM
// chain awake, so connecting/disconnecting this pipe starts/stops it. Never imports core.
// spec: docs/spec/orchestration/pipes.md#heatmap-pipe

import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { createBrick, frameSpec, type Brick } from "./brick.js";

/** Reactive normalization bounds — an absent field auto-normalizes from that
 *  frame's own min/max. */
export type HeatmapParams = {
  min?: number;
  max?: number;
};

export interface HeatmapPipeSeam {
  advertise(spec: PipeSpec): number;
  unadvertise(pipeId: string): void;
  attach(sourcePipeId: string, pipeId: string, params: HeatmapParams): void;
  retune(pipeId: string, params: HeatmapParams): void;
  detach(pipeId: string): void;
}

export interface HeatmapPipeOptions {
  params?: HeatmapParams;
  /** Ring footprint (max dims — the source's max footprint). */
  maxWidth: number;
  maxHeight: number;
}

export interface HeatmapHandle extends Brick {
  /** Reactively retune the normalization (applied on the next frame). */
  retune(params: HeatmapParams): void;
}

export function createHeatmapPipe(
  seam: HeatmapPipeSeam,
  sourcePipeId: string,
  pipeId: string,
  opts: HeatmapPipeOptions,
): HeatmapHandle {
  const { maxWidth, maxHeight } = opts;
  const brick = createBrick(
    seam,
    frameSpec(pipeId, maxWidth, maxHeight, { max: { width: maxWidth, height: maxHeight } }),
    () => seam.attach(sourcePipeId, pipeId, opts.params ?? {}),
    () => seam.detach(pipeId),
  );
  return { ...brick, retune: (p) => seam.retune(pipeId, p) };
}
