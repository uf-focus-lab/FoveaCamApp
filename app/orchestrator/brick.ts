// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One lifecycle for every native brick that publishes into a pipe: advertise, attach
// (rolled back on failure), retire in reverse order. Seam-injected; never imports core.
// spec: docs/spec/orchestration/pipes.md#create-brick

import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";

export interface PipeAdvertiser {
  advertise(spec: PipeSpec): number;
  unadvertise(pipeId: string): void;
}

export interface Brick {
  readonly pipeId: string;
  /** Detach the producer, then un-advertise (consumers see CLOSED). Idempotent. */
  retire(): void;
}

export function createBrick(
  pipes: PipeAdvertiser,
  spec: PipeSpec,
  attach: () => void,
  detach: () => void,
): Brick {
  pipes.advertise(spec);
  try {
    attach();
  } catch (e) {
    pipes.unadvertise(spec.id);
    throw e;
  }
  let retired = false;
  return {
    pipeId: spec.id,
    retire() {
      if (retired) return;
      retired = true;
      try {
        detach();
      } finally {
        pipes.unadvertise(spec.id);
      }
    },
  };
}

export interface FrameSpecOptions {
  pixelFormat?: string;
  dtype?: PipeSpec["dtype"];
  channels?: number;
  bytesPerElement?: number;
  /** Ring footprint of a variable-size pipe; frames carry their active dims. */
  max?: { width: number; height: number };
  ringDepth?: number;
}

/** A frame pipe spec; RGBA8 by default. */
export function frameSpec(
  id: string,
  width: number,
  height: number,
  {
    pixelFormat = "RGBA8",
    dtype = "U8",
    channels = 4,
    bytesPerElement = 1,
    max,
    ringDepth = 4,
  }: FrameSpecOptions = {},
): PipeSpec {
  const w = Math.round(width);
  const h = Math.round(height);
  const pixel = channels * bytesPerElement;
  return {
    id,
    pixelFormat,
    dtype,
    width: w,
    height: h,
    channels,
    stride: w * pixel,
    bytesPerFrame: w * h * pixel,
    ringDepth,
    ...(max
      ? { maxWidth: max.width, maxHeight: max.height, maxBytes: max.width * max.height * pixel }
      : {}),
  };
}
