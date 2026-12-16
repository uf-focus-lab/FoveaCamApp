// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { VisitLoop, type PlannedVisit } from "@modules/multi-fovea/planner/loop";
import { predictedVisitAngle, TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { earliestTrigger, type PreviousExposure } from "@modules/multi-fovea/planner/schedule";
import { movingStripRig, type StripScene } from "./moving-strip-scenes";

export function stripReplay(scene: StripScene, originUs = 0) {
  const roster = new TargetRoster();
  roster.sync(scene.targets);
  const predictor = new TargetPredictor();
  let frameIndex = 0;
  const feed = (nowUs: number) => {
    while (scene.frames[frameIndex] && scene.frames[frameIndex].readyUs + originUs <= nowUs) {
      const frame = scene.frames[frameIndex++];
      for (const [id, observed] of Object.entries(frame.strips)) {
        const target = roster.get(id);
        if (!target) continue;
        predictor.observe(target, {
          ...observed, generation: target.generation, atUs: frame.atUs + originUs,
          generatedAtUs: frame.readyUs + originUs, frameId: "wide:" + frameIndex,
          status: observed.center ? "tracked" : "lost", noiseRad: .00032,
        });
      }
    }
    return nowUs;
  };
  return { roster, predictor, feed };
}

export async function simulateStripReplay(scene: StripScene, uploadUs: (turn: PlannedVisit) => number, rig = movingStripRig()) {
  const { roster, predictor, feed } = stripReplay(scene);
  const loop = new VisitLoop(roster, predictor, rig);
  const accepted: PlannedVisit[] = [];
  const failures: Record<string, number> = {};
  const previousExposure: Partial<Record<"L" | "R", PreviousExposure>> = {};
  let nowUs = 0;
  let bankReleaseUs = 0;
  let previousCloseUs = 0;
  const fail = (reason: string) => { failures[reason] = (failures[reason] ?? 0) + 1; };
  while (nowUs < scene.spanUs) {
    const turn = await loop.prepareRolling(feed(nowUs), async at => feed(nowUs = Math.max(nowUs, at)));
    if (!turn) break;
    if (turn.kind === "skipped") {
      fail(turn.reason);
      // An empty pass yields until a fresh wide observation. Model that rather
      // than retrying endlessly at one virtual timestamp.
      nowUs += 1_000;
      continue;
    }
    const { schedule, motion } = turn;
    const reservedAtUs = Math.max(nowUs, bankReleaseUs) + uploadUs(turn);
    if (reservedAtUs >= schedule.startUs) {
      fail("Simulated missed upload deadline");
      nowUs = reservedAtUs;
      continue;
    }
    const previous = accepted.at(-1);
    if (previous && schedule.directHandoff) {
      const splice = previous.schedule.startUs + previous.motion.handoff.tOffsetUs;
      if (splice !== schedule.startUs) throw new Error("Direct handoff missed the predecessor splice");
    } else if (previous && schedule.startUs < previous.schedule.endUs) {
      throw new Error("Fallback overlaps the predecessor trajectory");
    }
    if (motion.peakSlewVoltsPerMs > rig.motion.maxSlewVoltsPerMs + 1e-6)
      throw new Error("Planned motion exceeds the calibrated slew budget");
    let closeUs = 0;
    for (const marker of schedule.markers) {
      const triggerUs = schedule.startUs + marker.tOffsetUs;
      closeUs = Math.max(closeUs, triggerUs + marker.pulseUs);
      for (const eye of marker.cameras) {
        const last = previousExposure[eye];
        if (last && triggerUs < earliestTrigger(last, marker.pulseUs, rig.cameras[eye]))
          throw new Error("Visit violates the camera exposure budget");
        previousExposure[eye] = { triggerUs, endUs: triggerUs + marker.pulseUs };
      }
    }
    loop.accept(turn);
    accepted.push(turn);
    // The queued bank promotes at its start, but only after the prior exposure
    // closes. Until both conditions hold, another upload would have no bank.
    bankReleaseUs = Math.max(schedule.startUs, previousCloseUs);
    previousCloseUs = closeUs;
    nowUs = Math.max(reservedAtUs, bankReleaseUs);
  }
  return { accepted, failures };
}

export function stripMetrics(scene: StripScene, accepted: PlannedVisit[]) {
  const median = (numbers: number[]) => numbers.toSorted((a, b) => a - b)[Math.floor(numbers.length / 2)];
  const compareAim = (turns: PlannedVisit[]) => {
    const forecast: number[] = [], hold: number[] = [];
    let next = 0;
    for (const turn of turns) {
      const first = turn.schedule.markers[0];
      const time = turn.schedule.startUs + first.tOffsetUs + first.pulseUs / 2;
      const center = turn.estimate?.center;
      const prediction = predictedVisitAngle(turn.target, turn.estimate, time);
      if (!center || !prediction) continue;
      while (scene.frames[next]?.atUs < time) next++;
      const end = scene.frames[next], begin = scene.frames[next - 1];
      const a = begin?.strips[turn.target.id]?.center, b = end?.strips[turn.target.id]?.center;
      if (!a || !b) continue;
      const fraction = (time - begin.atUs) / (end.atUs - begin.atUs);
      const actual = { x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction };
      forecast.push(Math.hypot(prediction.x - actual.x, prediction.y - actual.y) * 1000);
      hold.push(Math.hypot(center.x - actual.x, center.y - actual.y) * 1000);
    }
    return forecast.length ? { samples: forecast.length, forecast: median(forecast), hold: median(hold) } : undefined;
  };
  return Object.fromEntries(scene.targets.map(target => {
    const trigger = (turn: PlannedVisit) => turn.schedule.startUs + turn.schedule.markers[0].tOffsetUs;
    const plans = accepted.filter(turn => turn.target.id === target.id && trigger(turn) >= 0 && trigger(turn) < scene.spanUs);
    const timestamps = plans.map(trigger);
    const gaps = timestamps.slice(1).map((time, i) => time - timestamps[i]);
    return [target.id.split("-")[0], {
      visits: timestamps.length, visitsPerSecond: timestamps.length * 1e6 / scene.spanUs,
      maxGapMs: Math.max(0, ...gaps) / 1_000,
      boundaryMs: timestamps.length ? [timestamps[0] / 1_000, (scene.spanUs - timestamps.at(-1)!) / 1_000]
        : [scene.spanUs / 1_000, scene.spanUs / 1_000],
      direct: plans.filter(turn => turn.schedule.directHandoff).length,
      centerErrorMedianMrad: compareAim(plans),
      axisTravelDeg: plans.slice(1).reduce((sum, turn, i) => {
        const axis = turn.schedule.profile?.scan_axis_deg ?? 0;
        const before = plans[i].schedule.profile?.scan_axis_deg ?? 0;
        return sum + Math.abs(((axis - before + 630) % 180) - 90);
      }, 0),
    }];
  }));
}
