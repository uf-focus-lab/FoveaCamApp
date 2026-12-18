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

type Sample = PlannedVisit["motion"]["samples"][number];
type Lane = { samples: Sample[]; loop: VisitLoop; turns: PlannedVisit[] };
type Additional = { entry: ReturnType<VisitLoop["monoEntries"]>[number]; turn: PlannedVisit };

function shiftedSamples(turn: PlannedVisit, startUs: number) {
  const shift = turn.schedule.startUs - startUs;
  return turn.motion.samples.map(sample => ({ ...sample, tOffsetUs: sample.tOffsetUs + shift }));
}

function appendLane(lane: Lane, turn: PlannedVisit, startUs: number, side: "left" | "right", bias: number, dv: number) {
  const next = shiftedSamples(turn, startUs);
  const shift = next[0].tOffsetUs;
  const splice = turn.schedule.directHandoff
    ? lane.samples.findIndex(sample => sample.tOffsetUs === shift) : lane.samples.length;
  const prev = lane.samples[Math.min(splice, lane.samples.length - 1)];
  if (!prev || !channels(prev[side], bias, dv).every((value, i) => value === channels(next[0][side], bias, dv)[i]))
    return;
  return [...lane.samples.slice(0, splice - Number(prev.tOffsetUs === shift && splice === lane.samples.length)), ...next];
}

function laneAt(samples: Sample[], side: "left" | "right") {
  let index = 0;
  return (t: number) => {
    while (index + 1 < samples.length && samples[index + 1].tOffsetUs <= t) index++;
    const a = samples[index], b = samples[index + 1];
    if (!b || t <= a.tOffsetUs) return a[side];
    const f = (t - a.tOffsetUs) / (b.tOffsetUs - a.tOffsetUs);
    return { x: a[side].x + f * (b[side].x - a[side].x), y: a[side].y + f * (b[side].y - a[side].y) };
  };
}

function mergeLanes(left: Sample[], right: Sample[]) {
  const times = [...new Set([...left, ...right].map(sample => sample.tOffsetUs))].sort((a, b) => a - b);
  const leftAt = laneAt(left, "left"), rightAt = laneAt(right, "right");
  return times.map(tOffsetUs => ({ tOffsetUs, left: leftAt(tOffsetUs), right: rightAt(tOffsetUs) }));
}

/** Fill two independent lanes up to the next stereo barrier or controller capacity. */
export function parallelVisitBank(loop: VisitLoop, first: PlannedVisit, nowUs: number,
                                  limits: Pick<VisitStatus, "maxSamples" | "maxMarkers" | "maxDurationUs">,
                                  bias: number, dv: number, toleranceUs: number, preparationUs?: number) {
  const eye = first.target.eyes;
  if (eye === "stereo" || limits.maxMarkers < 2) return;
  const otherEye = eye === "L" ? "R" : "L";
  const otherEntries = loop.monoEntries(otherEye);
  if (!otherEntries.length) return;
  const { startUs } = first.schedule;
  const otherLoop = loop.fork();
  const second = otherLoop.planLaneEntry(otherEntries[0], nowUs, first.visit + 1, startUs, false, first.schedule.directHandoff, preparationUs);
  if (second?.kind !== "planned" || second.schedule.startUs < startUs ||
      second.schedule.startUs >= first.schedule.endUs ||
      (first.schedule.directHandoff && (!second.schedule.directHandoff || second.schedule.startUs !== startUs))) return;

  const firstLoop = loop.fork();
  firstLoop.accept(first);
  const firstLane: Lane = { samples: shiftedSamples(first, startUs), loop: firstLoop, turns: [first] };
  const otherLane: Lane = { samples: shiftedSamples(second, startUs), loop: otherLoop, turns: [second] };
  const lanes = eye === "L" ? { L: firstLane, R: otherLane } : { L: otherLane, R: firstLane };
  const entries = { [eye]: loop.monoEntries(eye), [otherEye]: otherEntries.slice(1) } as Record<"L" | "R", Additional["entry"][]>;
  const additional: Additional[] = [{ entry: otherEntries[0], turn: second }];
  const fits = (samples: ReturnType<typeof mergeLanes>) =>
    samples.length <= limits.maxSamples && samples.at(-1)!.tOffsetUs <= limits.maxDurationUs;
  let samples = mergeLanes(lanes.L.samples, lanes.R.samples);
  if (!fits(samples)) return;
  let markerCount = first.schedule.markers.length + second.schedule.markers.length;
  if (markerCount > limits.maxMarkers) return;
  for (let progress = true; progress && markerCount < limits.maxMarkers;) {
    progress = false;
    for (const direction of ["L", "R"] as const) {
      const lane = lanes[direction], opposite = lanes[direction === "L" ? "R" : "L"];
      const entry = entries[direction][0];
      if (!entry) continue;
      const branch = lane.loop.fork();
      const turn = branch.planLaneEntry(entry, nowUs, first.visit + additional.length + 1, startUs, true);
      if (turn?.kind !== "planned" || markerCount + turn.schedule.markers.length > limits.maxMarkers) continue;
      if (turn.schedule.startUs - startUs >= opposite.samples.at(-1)!.tOffsetUs) continue;
      const path = appendLane(lane, turn, startUs, direction === "L" ? "left" : "right", bias, dv);
      if (!path) continue;
      const combined = direction === "L" ? mergeLanes(path, opposite.samples) : mergeLanes(opposite.samples, path);
      if (!fits(combined)) continue;
      lane.samples = path;
      lane.loop = branch;
      lane.turns.push(turn);
      entries[direction].shift();
      additional.push({ entry, turn });
      samples = combined;
      markerCount += turn.schedule.markers.length;
      progress = true;
    }
  }
  const visits = [first, ...additional.map(({ turn }) => turn)]
    .sort((a, b) => a.schedule.startUs - b.schedule.startUs || a.visit - b.visit);
  const indexed = visits.flatMap(turn => turn.schedule.markers.map((marker, logicalMarker) => ({
    turn, logicalMarker, marker: { ...marker, tOffsetUs: marker.tOffsetUs + turn.schedule.startUs - startUs },
  }))).sort((a, b) => a.marker.tOffsetUs - b.marker.tOffsetUs);
  const { left, right } = samples.at(-1)!;
  const angles = {
    left: lanes.L.turns.at(-1)!.motion.samples.at(-1)!.angles.left,
    right: lanes.R.turns.at(-1)!.motion.samples.at(-1)!.angles.right,
  };
  const endUs = startUs + samples.at(-1)!.tOffsetUs;
  const closeUs = startUs + Math.max(...indexed.map(({ marker }) => marker.tOffsetUs + marker.pulseUs));
  const draft = loop.fork();
  // The next bank can take over at a real sample where each lane is either
  // at its compiled handoff or already at rest. The firmware still owns all
  // current exposures until it reports their completion.
  const lastLeft = lanes.L.turns.at(-1)!, lastRight = lanes.R.turns.at(-1)!;
  const leftJoin = lastLeft.schedule.startUs + lastLeft.motion.handoff.tOffsetUs;
  const rightJoin = lastRight.schedule.startUs + lastRight.motion.handoff.tOffsetUs;
  const joinUs = Math.max(leftJoin, rightJoin);
  const leftStill = joinUs >= lastLeft.schedule.endUs, rightStill = joinUs >= lastRight.schedule.endUs;
  const latestTriggerUs = startUs + indexed.at(-1)!.marker.tOffsetUs;
  const join = samples.find(sample => sample.tOffsetUs === joinUs - startUs);
  const handoff = join && (joinUs === leftJoin || leftStill) && (joinUs === rightJoin || rightStill) &&
    (joinUs >= closeUs || (closeUs - joinUs <= Protocol.Limits.MIRROR_LEAD_US &&
      joinUs >= latestTriggerUs + Math.max(1_000, toleranceUs)))
    ? { ...join, position: {
      left: leftStill ? angles.left : lastLeft.motion.handoff.position.left,
      right: rightStill ? angles.right : lastRight.motion.handoff.position.right,
    }, velocity: {
      left: leftStill ? { x: 0, y: 0 } : lastLeft.motion.handoff.velocity.left,
      right: rightStill ? { x: 0, y: 0 } : lastRight.motion.handoff.velocity.right,
    } } : undefined;
  draft.acceptParallel(first, additional, startUs, endUs, closeUs, { left, right }, angles, handoff);
  const lastExposure = (lane: Lane, eye: "L" | "R") => lane.turns.at(-1)!.schedule.nextPrevious[eye];
  const program: VisitProgram = {
    visit: first.visit,
    schedule: { startUs, endUs, markers: indexed.map(({ marker }) => marker) },
    motion: { samples },
  };
  return { loop: draft, program, visits, owner: indexed.map(({ turn }) => turn),
    markerIndices: indexed.map(({ logicalMarker }) => logicalMarker),
    nextPrevious: { L: lastExposure(lanes.L, "L"), R: lastExposure(lanes.R, "R") }, parallel: true as const };
}
