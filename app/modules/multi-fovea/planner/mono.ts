// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import { ROLLING_LIMITS } from "./defaults";
import { inField, type RollingField } from "./field";
import { localTiming } from "./schedule";
import type { TargetDefinition } from "./targets";

type Eye = "L" | "R";

function serviceUs(target: TargetDefinition, eyes: Eye) {
  // Estimate per-mirror work using the same waveform and release timing as
  // the visit scheduler. Transfers and camera deadlines are resolved later.
  try {
    const { entryUs, exitUs, objectSettleUs } = ROLLING_LIMITS;
    return localTiming({ program: target.program, eyes, entryUs, exitUs, objectSettleUs,
      stationaryObject: target.location.kind === "fixed" }).durationUs;
  } catch {
    // The editor may contain a temporarily invalid timing while it is edited.
    return 0;
  }
}

export function assignMonoEyes(
  roster: readonly TargetDefinition[],
  field: RollingField | null | undefined,
  aims: ReadonlyMap<string, Point2d | undefined>,
  autoOrder = false,
) {
  // Only switch a reachable assignment for a meaningful reduction in lane time.
  const moveCostUs = 2_000;
  const result = new Map<string, Eye>();
  let load = { L: 0, R: 0 };
  let flexible: { target: TargetDefinition; eyes: Eye; choices: Eye[]; duration: Record<Eye, number> }[] = [];

  function assignSegment() {
    let best = Infinity, fewestMoves = Infinity;
    const chosen: Eye[] = [];
    function search(i: number, left: number, right: number, moves: number) {
      if (i === flexible.length) {
        const score = Math.max(left, right) + moves * moveCostUs;
        if (score < best || (score === best && moves < fewestMoves)) {
          best = score;
          fewestMoves = moves;
          flexible.forEach(({ target }, j) => result.set(target.id, chosen[j]));
        }
        return;
      }
      const { eyes, choices, duration } = flexible[i];
      for (const eye of choices) {
        chosen[i] = eye;
        search(i + 1, left + (eye === "L" ? duration.L : 0), right + (eye === "R" ? duration.R : 0),
          moves + Number(eye !== eyes));
      }
    }
    search(0, load.L, load.R, 0);
    load = { L: 0, R: 0 };
    flexible = [];
  }

  // Live rosters have at most eight tiles. Enumerate each segment independently
  // because a stereo visit waits for both mirror lanes.
  const barrier = autoOrder ? roster.findIndex(target => target.enabled && target.eyes === "stereo") : -1;
  const cycle = barrier > 0 && !roster.slice(barrier + 1).some(target => target.enabled && target.eyes === "stereo")
    ? [...roster.slice(barrier), ...roster.slice(0, barrier)] : roster;
  for (const target of cycle) {
    const { eyes } = target;
    if (!target.enabled) continue;
    if (eyes === "stereo") {
      assignSegment();
      continue;
    }
    if (!target.autoEye) {
      load[eyes] += serviceUs(target, eyes);
      continue;
    }
    const other = eyes === "L" ? "R" : "L";
    const { location } = target;
    const aim = aims.get(target.id) ?? (location.kind === "fixed" ? location.angle : field && {
      x: Math.atan((location.roi.x + location.roi.width / 2 - field.center.x) / field.focal.x) + location.aimOffset.x,
      y: Math.atan((location.roi.y + location.roi.height / 2 - field.center.y) / field.focal.y) + location.aimOffset.y,
    });
    const currentReachable = !field || !aim || inField(field, eyes, aim);
    const otherReachable = !field || !aim || inField(field, other, aim);
    const choices: Eye[] = otherReachable ? currentReachable ? [eyes, other] : [other] : [eyes];
    flexible.push({ target, eyes, choices, duration: { L: serviceUs(target, "L"), R: serviceUs(target, "R") } });
  }
  assignSegment();
  return result;
}
