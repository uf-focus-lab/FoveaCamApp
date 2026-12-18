// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import type { MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import type { AimView, Pt } from "./procedure";
import type { Rig } from "./rig";
import { measurementEyes, NEUTRAL, type LiveEye, type LiveSettings, type VoltagePair } from "./study";

type Views = Partial<Record<LiveEye, AimView>>;
const side = { L: "left", R: "right" } as const;
/** Pose agreement in volts. */
const AT_POSE_V = 0.01;

/** Holds the mirrors at `to`, in identity calibration, once the planner has
 *  them there. */
export async function steer(lease: MotionLease, to: VoltagePair, signal: AbortSignal) {
  lease.follow("L", { volts: to.left });
  lease.follow("R", { volts: to.right });
  const deadline = performance.now() + 1_000;
  for (;;) {
    await sleep(10, undefined, { signal });
    const pose = lease.poseAt(hostNowNs());
    const at = (eye: "left" | "right") => {
      const p = pose?.[eye];
      return !!p && p.held && Math.abs(p.volts.x - to[eye].x) <= AT_POSE_V && Math.abs(p.volts.y - to[eye].y) <= AT_POSE_V;
    };
    if (at("left") && at("right")) return;
    if (performance.now() > deadline) throw new Error("Mirror aim could not be confirmed");
  }
}

/** Steers each selected mirror onto the LED the wide view found: a search
 *  along the wide ray in steps of disparity until each fovea sees it, then
 *  refinement from each fovea's own image until it sits inside the ring. */
export async function aimMirrors(rig: Rig, wide: Pt, settings: LiveSettings, baselineMm: number,
                                 sample: (pose: VoltagePair) => Promise<Views>) {
  const eyes = measurementEyes(settings.eye);
  const locked = new Set<LiveEye>();
  let target = NEUTRAL;
  for (let i = 0; i <= 10 && locked.size < eyes.length; i++) {
    const range = i === 0 ? null : baselineMm / (2 * Math.tan(0.01 * i));
    const candidate = rig.aimPose(wide, range);
    target = { ...target };
    for (const eye of eyes) if (!locked.has(eye)) target[side[eye]] = candidate[side[eye]];
    const views = await sample(target);
    for (const eye of eyes) if (views[eye]?.spot && !views[eye]!.rejection) locked.add(eye);
  }
  if (locked.size !== eyes.length) return target;
  for (let pass = 0; pass < 6; pass++) {
    const views = await sample(target);
    if (eyes.every(eye => views[eye]?.inside)) return target;
    target = { ...target };
    for (const eye of eyes) {
      const view = views[eye];
      if (!view?.spot || view.rejection) return target;
      if (!view.inside) target[side[eye]] = rig.refineAim(eye, target[side[eye]], view.spot);
    }
  }
  return target;
}
