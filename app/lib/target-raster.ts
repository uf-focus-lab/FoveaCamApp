// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The calibration target as display pixels. Drawn here rather than by the browser,
// so that every display shows the pixels the reference detector was tested with
// (`panel` in scripts/target-detect.py).
// spec: docs/spec/orchestration/orchestrator-runtime.md#target-page

import { frameBit, FRAME_MODULES, type TargetLayout } from "./target-pattern";

/** Samples per pixel and axis of a dot's edge. */
const SAMPLES = 8;

/** Coverage of one dot, 0-1, `2 ceil(r)` pixels wide around its center. */
function dotCoverage(diameter: number): { size: number; cover: Float32Array } {
  const r = diameter / 2, n = Math.ceil(r), size = 2 * n, cover = new Float32Array(size * size);
  const at = (i: number) => (i + 0.5) / SAMPLES - n;
  for (let y = 0; y < size * SAMPLES; y++)
    for (let x = 0; x < size * SAMPLES; x++)
      if (Math.hypot(at(x), at(y)) <= r) cover[Math.floor(y / SAMPLES) * size + Math.floor(x / SAMPLES)]! += 1 / SAMPLES ** 2;
  return { size, cover };
}

/** The green value of every pixel, row by row; `peak` is that of a dot's inside. */
export function rasterTarget(layout: TargetLayout, peak = 255): Uint8Array {
  const { width, height, module, dots, markers } = layout, image = new Uint8Array(width * height);
  const { size, cover } = dotCoverage(layout.dot), sprite = Uint8Array.from(cover, c => Math.round(c * peak));
  for (const { u, v } of dots)
    for (let y = 0; y < size; y++)
      image.set(sprite.subarray(y * size, (y + 1) * size), (v - size / 2 + y) * width + u - size / 2);
  for (const { id, u, v } of markers)
    for (let row = 0; row < FRAME_MODULES; row++)
      for (let column = 0; column < FRAME_MODULES; column++) {
        if (!frameBit(id, row, column)) continue;
        const left = u + (column - FRAME_MODULES / 2) * module, top = v + (row - FRAME_MODULES / 2) * module;
        for (let y = top; y < top + module; y++) image.fill(peak, y * width + left, y * width + left + module);
      }
  return image;
}
