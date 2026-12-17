// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { VisitProgram, VisitStatus } from "@orchestrator/visit-controller";
import { channels } from "@lib/controller-codec";
import { Protocol } from "core/Controller";
import type { PlannedVisit, VisitLoop } from "./loop";

const maximumBankUs = 115_000;

/** Keep the compiled DAC samples through each validated direct handoff. */
export function fixedVisitBank(loop: VisitLoop, first: PlannedVisit, nowUs: number, passes: number,
                               targets: number, limits: VisitStatus, bias: number, dv: number) {
  const visits = [first];
  let draft = loop.fork();
  draft.accept(first);
  const bankReleasedUs = draft.bankReleasedUs!;
  const { startUs } = first.schedule;
  const spanUs = Math.min(maximumBankUs, limits.maxDurationUs);
  const sampleLimit = Math.min(limits.maxSamples, Protocol.Limits.VISIT_CACHE_SAMPLES);
  let samples: VisitProgram["motion"]["samples"] = first.motion.samples;
  const markers = [...first.schedule.markers];
  const owner: PlannedVisit[] = markers.map(() => first);
  let last = first;
  const result = () => {
    draft.setBankReleasedUs(bankReleasedUs);
    const program: VisitProgram = {
      visit: first.visit,
      schedule: { startUs, endUs: last.schedule.endUs, markers: [...markers] },
      motion: { samples },
    };
    return { loop: draft, program, visits: [...visits], owner: [...owner], last };
  };
  // Keep the first full rotation as the fallback while trying a second.
  // If even one rotation exceeds capacity, keep the valid prefix.
  let singleRotation: ReturnType<typeof result> | undefined;
  for (let i = 1; i < Math.min(limits.maxMarkers, 2 * targets) && draft.nextPass <= passes; i++) {
    const branch = draft.fork();
    const turn = branch.nextInBank(nowUs);
    if (turn?.kind !== "planned" || !turn.schedule.directHandoff || turn.schedule.endUs - startUs > spanUs ||
        markers.length + turn.schedule.markers.length > limits.maxMarkers) break;
    const shift = turn.schedule.startUs - startUs;
    const splice = samples.findIndex(sample => sample.tOffsetUs === shift);
    if (splice < 1 || splice + turn.motion.samples.length > sampleLimit) break;
    const a = samples[splice], b = turn.motion.samples[0];
    const nextPose = [...channels(b.left, bias, dv), ...channels(b.right, bias, dv)];
    if (![...channels(a.left, bias, dv), ...channels(a.right, bias, dv)].every((value, i) => value === nextPose[i])) break;
    const nextMarker = turn.schedule.markers[0].tOffsetUs + shift;
    const prev = markers.at(-1)!;
    if (nextMarker <= prev.tOffsetUs + prev.pulseUs) break;
    samples = [...samples.slice(0, splice), ...turn.motion.samples.map(sample =>
      ({ ...sample, tOffsetUs: shift + sample.tOffsetUs }))];
    for (const marker of turn.schedule.markers) {
      markers.push({ ...marker, tOffsetUs: shift + marker.tOffsetUs });
      owner.push(turn);
    }
    visits.push(turn);
    last = turn;
    draft = branch;
    if (visits.length === targets) singleRotation = result();
  }
  if (visits.length < 2) return;
  return visits.length === 2 * targets ? result() : singleRotation ?? result();
}
