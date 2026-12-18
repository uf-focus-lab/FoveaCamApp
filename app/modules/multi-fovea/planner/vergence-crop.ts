// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { TargetExposure } from "../contract";
import type { VisitEvent } from "@orchestrator/visit-controller";
import type { PlannedVisit } from "./loop";
import { predictedVisitAngle } from "./prediction";
import type { RollingField } from "./field";
import type { StereoProjection } from "./vergence";

import { trackingVergenceToleranceUs } from "../vergence-sync";

function inverse(h: ArrayLike<number>) {
  const [a,b,c,d,e,f,g,i,j] = Array.from(h);
  const cofactors = [e*j-f*i, c*i-b*j, b*f-c*e, f*g-d*j, a*j-c*g, c*d-a*f, d*i-e*g, b*g-a*i, a*e-b*d];
  const determinant = a*cofactors[0] + b*cofactors[3] + c*cofactors[6];
  if (!(Math.abs(determinant) > 1e-10)) return;
  return cofactors.map(value => value / determinant);
}

export function wideVergenceCrop(exposure: TargetExposure, turn: PlannedVisit, event: VisitEvent,
                                 offsetUs: number, projection: StereoProjection, field: RollingField) {
  const midpoints = exposure.eyes.map(eye => {
    const edge = event.edges[eye]!;
    return (edge.riseUs + edge.fallUs) / 2;
  });
  if (Math.max(...midpoints) - Math.min(...midpoints) > trackingVergenceToleranceUs) return;
  const atUs = midpoints.reduce((sum, value) => sum + value, 0) / midpoints.length;
  const aim = predictedVisitAngle(turn.target, turn.estimate, atUs);
  if (!aim) return;
  const { focal, center } = field;
  const crop: NonNullable<TargetExposure["wideVergence"]> = {
    atUs: atUs + exposure.endUs - event.triggerEndUs,
    center: { x: center.x + focal.x * Math.tan(aim.x), y: center.y + focal.y * Math.tan(aim.y) },
    eyes: {},
  };
  if (turn.target.location.kind === "track") {
    const before = predictedVisitAngle(turn.target, turn.estimate, atUs - 1000);
    const after = predictedVisitAngle(turn.target, turn.estimate, atUs + 1000);
    if (!before || !after) return;
    crop.velocityPxPerUs = {
      x: focal.x * (Math.tan(after.x) - Math.tan(before.x)) / 2000,
      y: focal.y * (Math.tan(after.y) - Math.tan(before.y)) / 2000,
    };
  }
  for (const [index, eye] of exposure.eyes.entries()) {
    const side = eye === "L" ? "left" : "right";
    const t = midpoints[index] - offsetUs - turn.schedule.startUs;
    const samples = turn.motion.samples;
    const i = samples.findIndex(sample => sample.tOffsetUs >= t);
    if (i < 1) return;
    const a = samples[i - 1], b = samples[i];
    const ratio = (t - a.tOffsetUs) / (b.tOffsetUs - a.tOffsetUs);
    const from = a.angles[side], to = b.angles[side];
    const x = from.x + ratio * (to.x - from.x);
    const y = from.y + ratio * (to.y - from.y);
    const h = inverse(projection.homography[eye]({ x, y }));
    if (!h) return;
    const size = projection.sizes?.[eye] ?? projection.size;
    const f = projection.focal[eye];
    crop.eyes[eye] = {
      inverseHomography: h,
      center: { x: size.width / 2, y: size.height / 2 + f.y * (Math.tan(aim.y) - Math.tan(y)) },
      scale: { x: f.x / focal.x, y: f.y / focal.y },
      toe: Math.tan(x) - Math.tan(aim.x),
    };
  }
  return crop;
}
