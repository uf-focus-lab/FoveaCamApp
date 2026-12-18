// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import type { Sight, WideSpot } from "./contract";
import { alignmentPose, refineAlignment } from "./live-alignment";
import { measurementEyes, NEUTRAL, type LiveEye, type LiveSettings, type VoltagePair } from "./study";

type Sights = Partial<Record<LiveEye, Sight>>;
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

export function centered(sight?: Sight) {
  return !!sight?.spot && Math.abs(sight.spot.x / sight.width - 0.5) < 0.05 &&
    Math.abs(sight.spot.y / sight.height - 0.5) < 0.05;
}

export async function aimMirrors(
  triple: CalibratedTriple, wide: WideSpot, settings: LiveSettings, rail: number,
  sample: (pose: VoltagePair, message: string) => Promise<Sights>,
) {
  const eyes = measurementEyes(settings.eye);
  const locked = new Set<LiveEye>();
  const baseline = triple.baselineMm ?? 200;
  let target = NEUTRAL;
  // One wide ray gives bearing only. Search in steps of angular disparity,
  // keeping an eye on the same LED as soon as it acquires it.
  for (let i = 0; i <= 10 && locked.size < eyes.length; i++) {
    const range = i === 0 ? null : baseline / (2 * Math.tan(0.01 * i));
    const candidate = alignmentPose(triple, wide, range, rail, settings.amplitudeV);
    target = { ...target };
    for (const eye of eyes) if (!locked.has(eye)) target[side[eye]] = candidate[side[eye]];
    const sights = await sample(target, "Finding the LED in the foveas.");
    for (const eye of eyes) {
      const spot = sights[eye]?.spot;
      if (spot && !spot.rejection) locked.add(eye);
    }
  }
  if (locked.size !== eyes.length)
    throw new Error("Could not identify the LED in each selected view. Check line of sight, brightness and calibration.");
  for (let pass = 0; pass < 6; pass++) {
    const sights = await sample(target, "Centering the LED.");
    if (eyes.every(eye => centered(sights[eye]) && !sights[eye]?.spot?.rejection)) return target;
    target = { ...target };
    for (const eye of eyes) {
      const spot = sights[eye]?.spot;
      if (!spot || spot.rejection) throw new Error(eye + " · " + (sights[eye]?.message ?? "No frame") + ". Check LED brightness.");
      if (!centered(sights[eye])) {
        const key = side[eye];
        target[key] = refineAlignment(triple, eye, target[key], spot, rail, settings.amplitudeV);
      }
    }
  }
  throw new Error("The LED did not center. Check the camera calibration and keep the rig still.");
}
