// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { setTimeout as sleep } from "node:timers/promises";
import { dac2volt, type origin } from "@lib/controller-codec";
import { angularPose, smoothStep } from "./angular";
import type { VisitRig } from "./loop";
import type { Controller } from "@orchestrator/controller";
import type { VisitStatus } from "@orchestrator/visit-controller";

export function heldPose({ pose }: VisitStatus) {
  const eye = (i: number) => ({ x: dac2volt(pose[i] - pose[i+1]), y: dac2volt(pose[i+2] - pose[i+3]) });
  return { left: eye(0), right: eye(4) };
}

export async function ramp(controller: Controller, from: typeof origin, to: typeof origin, rig: VisitRig) {
  const { A2V, voltageLimit, maxSlewVoltsPerMs } = rig.motion;
  const a = angularPose(from, A2V, rig.V2A), b = angularPose(to, A2V, rig.V2A);
  const stepLimit = Math.min(1, 2 * maxSlewVoltsPerMs);
  function sample(t: number) {
    const w = smoothStep(t);
    const side = (k: keyof typeof origin) => ({
      x: a[k].x + (b[k].x - a[k].x) * w,
      y: a[k].y + (b[k].y - a[k].y) * w,
    });
    return t === 1 ? to : { left: A2V.L(side("left")), right: A2V.R(side("right")) };
  }
  for (let steps = 8; steps <= 4096;) {
    const poses = Array.from({ length: steps }, (_, i) => sample((i + 1) / steps));
    let peak = 0, previous = from;
    for (const pose of poses) {
      for (const key of ["left", "right"] as const) for (const axis of ["x", "y"] as const) {
        const v = pose[key][axis];
        if (!(Math.abs(v) <= voltageLimit)) throw new Error("Transfer outside calibrated voltage limit");
        peak = Math.max(peak, Math.abs(v - previous[key][axis]));
      }
      previous = pose;
    }
    if (peak > stepLimit) {
      steps = Math.ceil(steps * peak / stepLimit);
      continue;
    }
    for (const pose of poses) {
      await sleep(2);
      await controller.actuate(pose);
    }
    return;
  }
  throw new Error("Cannot resolve calibrated transfer");
}
