// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// When a platform sequence can run and the way it walks, as plain functions.
// spec: docs/spec/application/calibrate-extrinsic.md#platform-sequences

import { OUTPUT_OFF } from "@lib/motion-status";
import type { PlatformAngles, PlatformBox, PlatformSequence } from "./contract";

export const DEFAULT_STEP_DEG = 1;
export const MIN_STEP_DEG = 0.1;
/** Part of a step a division or a sum may round away. */
const ROUNDING = 1e-9;

export interface Block {
  code: "not_ready" | "halted" | "busy" | "no_box";
  message: string;
}

/** What keeps each command from running now; null = it can. */
export function sequenceBlocks({ ready, halted, step, sequence }: {
  ready: boolean;
  /** The mirror output is off. */
  halted: boolean;
  step: "CAL" | "FIN" | "PRV";
  sequence: Pick<PlatformSequence, "phase" | "box">;
}): Record<"capture" | "findLimits" | "runZigzag", Block | null> {
  const start: Block | null =
    step !== "CAL" ? { code: "not_ready", message: "The app is not in the Calibrate step." }
    : !ready ? { code: "not_ready", message: "The app is not ready." }
    : sequence.phase !== "idle" ? { code: "busy", message: "A calibration sequence is running." }
    : null;
  const move: Block | null = start ?? (halted ? { code: "halted", message: OUTPUT_OFF } : null);
  return {
    capture: start,
    findLimits: move,
    runZigzag: move ?? (sequence.box ? null : { code: "no_box", message: "Run findLimits first." }),
  };
}

const spread = ([from, to]: readonly [number, number], count: number): number[] =>
  count === 1 ? [(from + to) / 2] : Array.from({ length: count }, (_, i) => from + ((to - from) * i) / (count - 1));

/** Rows of constant tilt, alternately left to right and right to left. */
export function serpentine(box: PlatformBox, cols: number, rows: number): PlatformAngles[] {
  return spread(box.tilt, rows).flatMap((tilt, row) => {
    const pans = spread(box.pan, cols);
    return (row % 2 ? pans.reverse() : pans).map(pan => ({ pan, tilt }));
  });
}

/** The way from one angle to another in moves of at most `step` degrees per axis, target last. */
export function steps(from: PlatformAngles, to: PlatformAngles, step: number): PlatformAngles[] {
  const pan = to.pan - from.pan, tilt = to.tilt - from.tilt;
  const count = Math.max(1, Math.ceil(Math.max(Math.abs(pan), Math.abs(tilt)) / step - ROUNDING));
  return Array.from({ length: count }, (_, i) =>
    i === count - 1 ? to : { pan: from.pan + (pan * (i + 1)) / count, tilt: from.tilt + (tilt * (i + 1)) / count });
}

/** How many whole steps fit in `reach` degrees. */
export const stepsWithin = (reach: number, step: number): number => Math.floor(reach / step + ROUNDING);
