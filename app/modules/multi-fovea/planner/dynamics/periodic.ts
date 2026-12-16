// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Pos } from "@lib/controller-codec";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { PlannedVisit } from "../loop";
import type { PeriodicMotionInput } from "./solver";

type Cubic = { x: number[]; y: number[]; drift?: Pos };
type Fit = CalibratedTriple["inputs"]["LE"]["A2V"];

function coefficients({ features, expansions, parameters }: Fit, drift?: Pos): Cubic {
  const terms = ["x^{3}", "x^{2} * y", "x * y^{2}", "y^{3}", "x^{2}", "x * y", "y^{2}", "x", "y", ""];
  if (features.join() !== "x,y" || expansions.join() !== terms.join() ||
      parameters.x.length !== terms.length || parameters.y.length !== terms.length)
    throw new Error("Unsupported angle-to-voltage calibration");
  return { x: parameters.x, y: parameters.y, drift };
}

export function voltageMaps({ LE, RE, config }: CalibratedTriple["inputs"]) {
  return { L: coefficients(LE.A2V, config.drift_l), R: coefficients(RE.A2V, config.drift_r) };
}

export function cubicMap(map: Cubic) {
  return ({ x, y }: Pos) => {
    x -= map.drift?.x ?? 0;
    y -= map.drift?.y ?? 0;
    const evaluate = (c: number[]) =>
      ((c[0]*x + c[1]*y + c[4])*x + (c[2]*y + c[5])*y + c[7])*x +
      ((c[3]*y + c[6])*y + c[8])*y + c[9];
    return { x: evaluate(map.x), y: evaluate(map.y) };
  };
}

export type Cycle = Pick<PeriodicMotionInput, "periodUs" | "samples" | "windows"> & {
  triggerDelayUs: number;
  targets: { id: string; revision: number }[];
};

export type ShadowInput = Omit<PeriodicMotionInput, "A2V"> & { triggerDelayUs: number; maps: ReturnType<typeof voltageMaps> };

export function cycleFromVisits(visits: PlannedVisit[], next: PlannedVisit): Cycle | undefined {
  const first = visits[0];
  if (!first || next.pass !== first.pass + 1 || next.target.id !== first.target.id ||
      next.target.revision !== first.target.revision || next.target.generation !== first.target.generation) return;
  const origin = first.schedule.startUs;
  const periodUs = next.schedule.startUs - origin;
  if (periodUs < 5000 || periodUs > 2047 * 50) return;
  const samples: Cycle["samples"][number][] = [];
  const windows: Cycle["windows"][number][] = [];
  for (const [index, visit] of visits.entries()) {
    const { schedule, motion } = visit;
    const after = visits[index + 1] ?? next;
    const end = motion.handoff.tOffsetUs;
    if (visit.pass !== first.pass || schedule.triggerDelayUs !== first.schedule.triggerDelayUs) return;
    if (!after.schedule.directHandoff || after.schedule.startUs !== schedule.startUs + end) return;
    const offset = schedule.startUs - origin;
    for (const { tOffsetUs, angles } of motion.samples) {
      if (tOffsetUs > end) break;
      if (tOffsetUs || !index) samples.push({ tOffsetUs: offset + tOffsetUs, angles });
    }
    // The baseline command leads the intended optical curve by the trigger delay.
    // Compare on the optical clock. The solver supplies its own phase advance.
    for (const { tOffsetUs, pulseUs, cameras } of schedule.markers) {
      const start = offset + tOffsetUs - schedule.triggerDelayUs;
      windows.push({ tOffsetUs: ((start % periodUs) + periodUs) % periodUs, pulseUs, cameras });
    }
  }
  if (samples.at(-1)?.tOffsetUs !== periodUs) return;
  const a = samples[0].angles, b = samples.at(-1)!.angles;
  for (const side of ["left", "right"] as const)
    if (Math.hypot(a[side].x - b[side].x, a[side].y - b[side].y) > 1e-8) return;
  return { periodUs, samples, windows, triggerDelayUs: first.schedule.triggerDelayUs, targets: visits.map(({ target: { id, revision } }) => ({ id, revision })) };
}
