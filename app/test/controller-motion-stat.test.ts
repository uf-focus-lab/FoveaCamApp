// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The renderer-facing motion summary of a motion probe.

import { describe, expect, it } from "vitest";
import type { MotionProbe } from "core/Motion";
import { TickMaximaFold, motionStat } from "@orchestrator/sessions/controller";

const lane = { state: "streaming", depthUs: 40_000, minDepthUs: 30_000, playingSeq: 1, tailSeq: 2, free: 3, inFlight: 1, lagUs: { x: 0, y: 0 }, program: { kind: "scan", laps: "repeated" } };
const probe = {
  lanes: [lane, { ...lane, state: "idle", minDepthUs: null, program: { kind: "idle", laps: "streamed" } }],
  clock: { residualUs: 12, errorUs: 140, driftPpm: 3, samples: 40 },
  replans: 5, lateRetries: 2, underruns: 1, unrecorded: 3, faults: 4,
  planning: { maxUs: 800, leadUs: 3000 },
  controller: { maxLoopGapUs: 90, tickJitterUs: 4, maxLateWriteUs: 7, envelopePeak: [850, 120] },
} as unknown as MotionProbe;

describe("motionStat", () => {
  it("carries guard envelope peaks, late retries, planner faults and tick maxima", () => {
    const ticks = new TickMaximaFold();
    ticks.add({ maxTickBusyUs: 20, maxTickPlaybackUs: 9 });
    ticks.add({ maxTickBusyUs: 31, maxTickPlaybackUs: 8 });
    const stat = motionStat(probe, { L: "a", R: null }, "cal", { lastPlannerFault: "Slew", tick: ticks.take() });
    expect(stat.lanes.map(l => l.laps)).toEqual(["repeated", null]);
    expect(stat.lateRetries).toBe(2);
    expect(stat.unrecorded).toBe(3);
    expect(stat.plannerFaults).toBe(4);
    expect(stat.lastPlannerFault).toBe("Slew");
    expect(stat.controller).toEqual({
      maxLoopGapUs: 90, tickJitterUs: 4, maxLateWriteUs: 7,
      envelopePeak: [0.85, 0.12], maxTickBusyUs: 31, maxTickPlaybackUs: 9,
    });
    expect(ticks.take()).toBeNull();
  });

  it("names a clock pair that takes too long, for as long as it does", () => {
    const of = (settling: boolean) => motionStat({ ...probe, clock: { ...probe.clock, settling } }, { L: null, R: null }, "cal", { lastPlannerFault: "Slew" });
    expect([of(true), of(false)].map(({ lastPlannerFault }) => lastPlannerFault)).toEqual(["clockSettling", "Slew"]);
  });

  it("reports unknown tick maxima before a controller state", () => {
    const stat = motionStat(probe, { L: null, R: null }, "cal");
    expect([stat.controller.maxTickBusyUs, stat.controller.maxTickPlaybackUs, stat.lastPlannerFault]).toEqual([null, null, null]);
  });
});
