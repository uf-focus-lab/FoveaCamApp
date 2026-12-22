// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import type { TargetExposure } from "../contract";
import type { RollingField } from "./field";
import type { StereoProjection } from "./vergence";
import type { Eye } from "@lib/eyes";
import { trackingVergenceToleranceUs } from "../vergence-sync";

function inverse(h: ArrayLike<number>) {
  const [a,b,c,d,e,f,g,i,j] = Array.from(h);
  const cofactors = [e*j-f*i, c*i-b*j, b*f-c*e, f*g-d*j, a*j-c*g, c*d-a*f, d*i-e*g, b*g-a*i, a*e-b*d];
  const determinant = a*cofactors[0] + b*cofactors[3] + c*cofactors[6];
  if (!(Math.abs(determinant) > 1e-10)) return;
  return cofactors.map(value => value / determinant);
}

export type CropInput = {
  /** Host µs at the middle of each eye's shutter. */
  midpointUs: Partial<Record<Eye, number>>;
  /** Modelled mirror angle of an eye at its shutter midpoint. */
  mirrorAngle(eye: Eye): Point2d | undefined;
  /** The target's direction at a host time. */
  aim(atUs: number): Point2d | undefined;
  tracked: boolean;
};

/** Where each fovea image lands on the wide frame taken at the exposure. */
export function wideVergenceCrop(input: CropInput, projection: StereoProjection, field: RollingField) {
  const eyes = Object.keys(input.midpointUs) as Eye[];
  const midpoints = eyes.map(eye => input.midpointUs[eye]!);
  if (!midpoints.length || Math.max(...midpoints) - Math.min(...midpoints) > trackingVergenceToleranceUs) return;
  const atUs = midpoints.reduce((sum, value) => sum + value, 0) / midpoints.length;
  const aim = input.aim(atUs);
  if (!aim) return;
  const { focal, center } = field;
  const crop: NonNullable<TargetExposure["wideVergence"]> = {
    atUs,
    center: { x: center.x + focal.x * Math.tan(aim.x), y: center.y + focal.y * Math.tan(aim.y) },
    eyes: {},
  };
  if (input.tracked) {
    const before = input.aim(atUs - 1000);
    const after = input.aim(atUs + 1000);
    if (!before || !after) return;
    crop.velocityPxPerUs = {
      x: focal.x * (Math.tan(after.x) - Math.tan(before.x)) / 2000,
      y: focal.y * (Math.tan(after.y) - Math.tan(before.y)) / 2000,
    };
  }
  for (const eye of eyes) {
    const mirror = input.mirrorAngle(eye);
    if (!mirror) return;
    const h = inverse(projection.homography[eye](mirror));
    if (!h) return;
    const size = projection.sizes?.[eye] ?? projection.size;
    const f = projection.focal[eye];
    crop.eyes[eye] = {
      inverseHomography: h,
      center: { x: size.width / 2, y: size.height / 2 + f.y * (Math.tan(aim.y) - Math.tan(mirror.y)) },
      scale: { x: f.x / focal.x, y: f.y / focal.y },
      toe: Math.tan(mirror.x) - Math.tan(aim.x),
    };
  }
  return crop;
}
