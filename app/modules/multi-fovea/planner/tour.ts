// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import type { TrajectoryMarker, TrajectorySample, TrajectorySpec } from "@orchestrator/controller";
import { VisitLoop, type PlannedVisit, type VisitRig } from "./loop";
import { TargetPredictor } from "./prediction";
import { earliestTrigger } from "./schedule";
import type { TargetRoster } from "./targets";

// Firmware 2.5 timestamped tables. Keep the native Controller out of the simulator.
const MAX_MARKERS = 8;
const MAX_SAMPLES = 4096;
const MAX_PERIOD_US = 0xffffffff;

type MarkerLabel = {
  visit: number;
  targetId: string;
  revision: number;
  label: string;
  marker: number;
};

function fixedPass(loop: VisitLoop, nowUs: number) {
  const visits: PlannedVisit[] = [];
  const pass = loop.nextPass;
  while (loop.nextPass === pass) {
    const turn = loop.next(nowUs);
    if (!turn) throw new Error("Static tour requires an enabled target");
    if (turn.kind === "skipped") throw new Error(`${turn.targetId}: ${turn.reason}`);
    visits.push(turn);
  }
  return visits;
}

function gcd(a: bigint, b: bigint): bigint {
  return b ? gcd(b, a % b) : a;
}

function repeatGridUs(hz: number) {
  const [whole, fraction = ""] = String(hz).split(".");
  const ticks = 1_000_000n * 10n ** BigInt(fraction.length);
  return ticks / gcd(ticks, BigInt(whole + fraction));
}

function samePose(a: TrajectorySample, b: TrajectorySample) {
  return a.left.x === b.left.x && a.left.y === b.left.y &&
    a.right.x === b.right.x && a.right.y === b.right.y;
}

/** A static proof table. Start at startUs with both mirrors already at spec.samples[0]. */
export function compileStaticTour(roster: TargetRoster, rig: VisitRig) {
  const targets = roster.list().filter(t => t.enabled);
  if (targets.some(t => t.location.kind !== "fixed")) throw new Error("Static tour requires fixed targets");
  if (targets.length > MAX_MARKERS) throw new Error("Static tour exceeds the 8 marker limit");

  // Reuse the same order and joins on the second pass so the repeated firmware table closes exactly.
  const ringJoins = new Map<string, number>();
  const loop = new VisitLoop(roster, new TargetPredictor(), {
    ...rig, preparationUs: 0, directHandoff: false, staticPass: { ringJoins },
  });
  for (const { target, schedule: s } of fixedPass(loop, rig.runOriginUs)) {
    if (target.program.kind === "ring")
      ringJoins.set(target.id, s.ringOffsetUs + s.startUs + s.entryUs - s.waveformUs);
  }
  const visits = fixedPass(loop, rig.runOriginUs);
  const startUs = visits[0].schedule.startUs;
  const samples: TrajectorySample[] = [];
  const markers: TrajectoryMarker[] = [];
  const labels: MarkerLabel[] = [];
  let phaseGridUs = 1n;
  for (const { visit, target, schedule, motion } of visits) {
    const shift = schedule.startUs - startUs;
    if (schedule.profile?.scan_mode === "linear") {
      const grid = repeatGridUs(schedule.profile.scan_hz);
      phaseGridUs *= grid / gcd(phaseGridUs, grid);
      if (phaseGridUs > MAX_PERIOD_US) throw new Error("Scan periods exceed the controller time range");
    }
    const previous = samples.at(-1);
    if (previous && !samePose(previous, motion.samples[0])) throw new Error("Discontinuous visit boundary");
    for (const sample of motion.samples) {
      if (previous?.tOffsetUs === shift && sample.tOffsetUs === 0) continue;
      samples.push({ ...sample, tOffsetUs: sample.tOffsetUs + shift });
    }
    schedule.markers.forEach(({ tOffsetUs, cameras, pulseUs }, marker) => {
      markers.push({ tOffsetUs: shift + tOffsetUs, cameras, pulseUs });
      labels.push({ visit, targetId: target.id, revision: target.revision, label: target.label, marker });
    });
  }
  if (markers.length > MAX_MARKERS) throw new Error("Static tour exceeds the 8 marker limit");
  const end = samples.at(-1)!;
  if (!samePose(samples[0], end)) throw new Error("Static tour does not return to its resting pose");

  let earliestRepeatUs = end.tOffsetUs;
  for (const eye of ["L", "R"] as const) {
    const first = markers.find(m => Array.isArray(m.cameras) && m.cameras.includes(eye));
    const last = visits.at(-1)!.schedule.nextPrevious[eye];
    if (first && last) {
      const ready = earliestTrigger(last, first.pulseUs, rig.cameras[eye]);
      earliestRepeatUs = Math.max(earliestRepeatUs, ready - startUs - first.tOffsetUs);
    }
  }
  const gridUs = Number(phaseGridUs);
  const periodUs = Math.ceil(earliestRepeatUs / gridUs) * gridUs;
  if (periodUs > MAX_PERIOD_US) throw new Error("Static tour exceeds the controller time range");
  const seamWaitUs = periodUs - end.tOffsetUs;
  if (seamWaitUs) samples.push({ ...end, tOffsetUs: periodUs });
  if (samples.length > MAX_SAMPLES) throw new Error("Static tour exceeds the 4096 sample limit");
  const spec: TrajectorySpec = { periodUs, samples, markers };
  return { spec, startUs, visits, labels, seamWaitUs };
}
