// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { origin } from "@lib/controller-codec";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Controller } from "@orchestrator/controller";
import { probeVisits } from "@orchestrator/visit-controller";
import { heldPose } from "../multi-fovea/planner/rig-poses";
import type { Sight, WideSpot } from "./contract";
import { alignmentPose, refineAlignment } from "./live-alignment";
import { atCenter, calibrationRail, LIVE_AXES, measurementEyes, type LiveEye, type LiveSettings } from "./live-plan";

type Center = typeof origin;
type Sights = Partial<Record<LiveEye, Sight>>;
const side = { L: "left", R: "right" } as const;

export async function steer(controller: Controller, to: Center, check: () => void) {
  const link = controller.visitTransport();
  check();
  const status = await probeVisits(link);
  const settings = await controller.visitSettings();
  if (!status.closed || !controller.enabled || settings.lpf !== 120 ||
      settings.bias !== link.bias || settings.dv !== link.dv)
    throw new Error("Cannot steer outside the idle 120 Hz configuration");
  const from = heldPose(status);
  const range = calibrationRail(link);
  let steps = 1;
  for (const eye of ["left", "right"] as const) for (const axis of LIVE_AXES) {
    if (!(Math.abs(to[eye][axis]) <= range && Math.abs(from[eye][axis]) <= range + 0.01))
      throw new Error("Aim outside the mirror range");
    steps = Math.max(steps, Math.ceil(Math.abs(to[eye][axis] - from[eye][axis]) / 0.25));
  }
  if (atCenter(status, link, to)) return;
  for (let i = 1; i <= steps; i++) {
    await sleep(2);
    check();
    if (!controller.enabled) throw new Error("Mirror output disabled during alignment");
    const point = (eye: keyof Center) => ({
      x: from[eye].x + i / steps * (to[eye].x - from[eye].x),
      y: from[eye].y + i / steps * (to[eye].y - from[eye].y),
    });
    await controller.actuate(i === steps ? to : { left: point("left"), right: point("right") });
  }
  if (!atCenter(await probeVisits(link), link, to)) throw new Error("Mirror aim could not be confirmed");
}

export function centered(sight?: Sight) {
  return !!sight?.spot && Math.abs(sight.spot.x / sight.width - 0.5) < 0.05 &&
    Math.abs(sight.spot.y / sight.height - 0.5) < 0.05;
}

export async function aimMirrors(
  triple: CalibratedTriple, wide: WideSpot, settings: LiveSettings, rail: number,
  sample: (pose: Center, message: string) => Promise<Sights>,
) {
  const eyes = measurementEyes(settings.eye);
  const locked = new Set<LiveEye>();
  const baseline = triple.baselineMm ?? 200;
  let target = origin;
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
