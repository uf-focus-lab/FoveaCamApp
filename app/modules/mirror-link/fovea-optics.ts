// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What each fovea sees at neutral aim: its own lens calibration, else the wide camera's
// scaled by the fovea's zoom. spec: docs/spec/application/mirror-link.md#parts

import type { Point2d } from "core/Geometry";
import type { Undistort } from "core/Vision";
import type { Eye } from "@lib/eyes";
import { deriveFoveaIntrinsics } from "@lib/stereo";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { sizeOf } from "@orchestrator/graph-nodes";
import { verticalScanFov } from "./amplitude";

const positive = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const angle = (v: number | undefined): v is number => positive(v) && v <= Math.PI;

/** `fov` in radians, NaN on an axis nothing tells; `focalPx` in the fovea frame's pixels,
 *  null where the wide camera or the zoom is not calibrated. */
export function foveaOptics(
  t: Pick<CalibratedTriple, "undistort" | "leases" | "magnification" | "zoomOverride">, side: Eye, own: Pick<Undistort, "fov"> | null,
): { fov: Point2d; focalPx: number | null } {
  const zoom = positive(t.zoomOverride) ? t.zoomOverride : t.magnification[side];
  let derived = { x: NaN, y: NaN }, focalPx: number | null = null;
  if (t.undistort && positive(zoom)) {
    try {
      const size = sizeOf(t.leases[side].camera);
      const { f } = deriveFoveaIntrinsics(t.undistort, { x: 0, y: 0 }, zoom, size);
      focalPx = f.x;
      derived = { x: verticalScanFov(f.x, size.width) ?? NaN, y: verticalScanFov(f.y, size.height) ?? NaN };
    } catch { /* No model of this fovea. */ }
  }
  const fov = own?.fov;
  return { fov: { x: angle(fov?.x) ? fov.x : derived.x, y: angle(fov?.y) ? fov.y : derived.y }, focalPx };
}
