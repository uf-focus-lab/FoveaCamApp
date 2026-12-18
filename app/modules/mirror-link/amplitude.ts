// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.

/** Intrinsic vertical fields of view in radians. Uses the smaller eye;
 *  distance and target geometry never participate. Round down the full sweep
 *  (90% of FoV) to whole degrees, then return its half-excursion amplitude. */
export function defaultScanAmplitude(
  leftFovRad: number,
  rightFovRad: number,
): number | null {
  if (
    ![leftFovRad, rightFovRad].every(
      (v) => Number.isFinite(v) && v > 0 && v <= Math.PI,
    )
  )
    return null;
  const fullSweep = 0.9 * ((Math.min(leftFovRad, rightFovRad) * 180) / Math.PI);
  return Math.floor(fullSweep + 8 * Number.EPSILON * 180) / 2;
}

/** Upper amplitude limit in degrees: at least twice either eye's intrinsic
 *  vertical FoV, rounded up to a whole degree. The automatic default remains
 *  based on the smaller eye and is deliberately independent of this limit. */
export function maximumScanAmplitude(
  leftFovRad: number,
  rightFovRad: number,
): number | null {
  if (
    ![leftFovRad, rightFovRad].every(
      (v) => Number.isFinite(v) && v > 0 && v <= Math.PI,
    )
  )
    return null;
  const degrees = (2 * Math.max(leftFovRad, rightFovRad) * 180) / Math.PI;
  return Math.ceil(degrees - 8 * Number.EPSILON * 360);
}

/** Neutral, distance-independent vertical FoV of a calibrated pinhole view.
 *  `focalY` is in the same image-pixel frame as `sensorHeight`. */
export function verticalScanFov(focalY: number, sensorHeight: number): number | null {
  if (![focalY, sensorHeight].every(v => Number.isFinite(v) && v > 0)) return null;
  return 2 * Math.atan(sensorHeight / (2 * focalY));
}


/** Half of 80% of the intrinsic angular span, in degrees. */
export function defaultZigzagAmplitude(fovRad: number): number | null {
  if (!Number.isFinite(fovRad) || fovRad <= 0 || fovRad > Math.PI) return null;
  return 0.4 * fovRad * 180 / Math.PI;
}
