// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Auto-vergence geometry on the session's side: the sizes and magnification of the
// match, and the pose a loop starts from. The law itself is native.
// spec: docs/spec/application/disparity-scope.md#needle-geometry

import type { Point2d, Size } from "core/Geometry";
import { distanceToVerge } from "@lib/stereo";

/** Fovea tile `dsize` for the needle SCALE node = `(width*scale)/zoom` per axis,
 *  landing the fovea view at `scale` px per wide px (CCOEFF is not scale-
 *  invariant, so it must meet the strip). `zoom` is the MATCH MAGNIFICATION (not
 *  the display crop zoom); `width`/`height` MUST be paired with `zoom`'s units —
 *  the session's `needleGeometry` owns the pairing (spec §needle-geometry). */
export function foveaTileSize(opts: {
  /** Frame width paired with `zoom` (fovea dims for measured, center for nominal). */
  width: number;
  /** Frame height, same pairing as `width`. */
  height: number;
  /** Match magnification (measured fovea↔wide ratio, else nominal zoom). */
  zoom: number;
  scale: number;
}): Size {
  const { width, height, zoom: z, scale: s } = opts;
  return { width: (width * s) / z, height: (height * s) / z };
}

// Re-export the fovea-footprint display math from the core-free
// display-geometry.ts (the renderer uses it and must not pull core/Vision) so
// the vision/control side keeps one import surface.
export { foveaFootprintOnWide } from "./display-geometry";

/** The fovea↔wide template-match magnification under the resolution order
 *  (spec §magnification): knob > per-triple override > measured > 1; each tier
 *  must be finite and > 0 or it falls through. `nominalZoom === 0` is "Auto". */
export function matchMagnification(
  measured: number | null | undefined,
  nominalZoom: number,
  tripleOverride?: number | null,
): number {
  if (Number.isFinite(nominalZoom) && nominalZoom > 0) return nominalZoom;
  if (tripleOverride != null && Number.isFinite(tripleOverride) && tripleOverride > 0)
    return tripleOverride;
  if (measured != null && Number.isFinite(measured) && measured > 0)
    return measured;
  return 1;
}

/** What the two eyes share: the ray's correction and half their vertical angle (rad), and
 *  the verge parameter (0 is parallel). */
export type VergenceSeed = { pan: Point2d; verge: number; v_shift: number };

/** The `{pan, verge, v_shift}` that puts the eyes on the gaze ANGLES `gL`/`gR` for a target
 *  on the ray `aT`. Angles, not volts: a round trip through the per-eye voltage maps makes a
 *  parallel gaze look converged.
 *
 *  @param parallelEps `|tan gL.x − tan gR.x|` below this is parallel (verge 0). */
export function seedVergence(
  gL: Point2d,
  gR: Point2d,
  aT: Point2d,
  baseline: number,
  parallelEps = 1e-9,
): VergenceSeed {
  const v_shift = (gL.y - gR.y) / 2;
  const rayY = (gL.y + gR.y) / 2;
  const tanDiff = Math.tan(gL.x) - Math.tan(gR.x);
  let rayX: number;
  let verge: number;
  if (Math.abs(tanDiff) < parallelEps) {
    rayX = (gL.x + gR.x) / 2;
    verge = 0;
  } else {
    const z = baseline / tanDiff;
    rayX = Math.atan2((z * (Math.tan(gL.x) + Math.tan(gR.x))) / 2, z);
    verge = distanceToVerge(z, baseline);
  }
  return { pan: { x: rayX - aT.x, y: rayY - aT.y }, verge, v_shift };
}
