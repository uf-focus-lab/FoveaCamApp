// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { channels, origin } from "@lib/controller-codec";
import { calibrationVisit, isNeutral, LIVE_EYES, matchExposure } from "@modules/calibrate-dynamics/live-plan";
import type { VisitEvent, VisitStatus, VisitTransport } from "@orchestrator/visit-controller";

const link: VisitTransport = { bias: 100, dv: 150, send: async p => p, subscribe: () => () => {} };
const limits: VisitStatus = {
  run: 0, closed: true, stopping: false, active: 0, queued: 0, staged: 0, finished: 0, accepted: 0,
  nowUs: 500_000, events: 0, fault: 0, maxMarkers: 8, maxSamples: 2048, maxDurationUs: 10_000_000,
  pose: [...channels(origin.left, link.bias, link.dv), ...channels(origin.right, link.bias, link.dv)],
};
const settings = { hz: 1000, dutyPct: 1, thresholdPct: 12, amplitudeV: 2, gainDb: 0 };
const budget = { minPulseUs: 30, maxPulseUs: 20_000, maxFps: 120, readoutUs: 12_000, overlap: false, guardUs: 2_000 };
const cameras = { L: budget, R: budget };

describe("live mirror calibration visits", () => {
  it("starts and ends at neutral with one axis driven and eight separated half-period exposures", () => {
    expect(isNeutral(limits, link)).toBe(true);
    const { motion, schedule } = calibrationVisit("y", 0, 500_000, settings, cameras, limits, link);
    expect(motion.samples[0]).toEqual({ ...origin, tOffsetUs: 0 });
    expect(motion.samples.at(-1)).toEqual({ ...origin, tOffsetUs: schedule.endUs - schedule.startUs });
    expect(motion.samples.every(k => k.left.x === 0 && k.right.x === 0 &&
      Math.abs(k.left.y) <= settings.amplitudeV && k.right.y === k.left.y)).toBe(true);
    expect(schedule.markers).toHaveLength(8);
    for (const [i, marker] of schedule.markers.entries()) {
      expect(marker.pulseUs).toBe(500);
      expect(marker.cameras).toEqual(LIVE_EYES);
      if (i) expect(marker.tOffsetUs - schedule.markers[i - 1].tOffsetUs).toBeGreaterThan(14_500);
    }
  });

  it("scans about the aligned pose and returns to the exact same endpoint", () => {
    const aim = { left: { x: 8.25, y: -3 }, right: { x: -25.5, y: 12 } };
    const { motion } = calibrationVisit("x", 0, 500_000, settings, cameras, limits, link, aim);
    for (const endpoint of [motion.samples[0], motion.samples.at(-1)]) expect(endpoint).toMatchObject(aim);
    expect(motion.samples[1].left.x).toBe(10.25);
    expect(motion.samples[1].right.x).toBe(-23.5);
  });

  it("leaves the non-measuring mirror neutral with its shutter closed", () => {
    const { motion, schedule } = calibrationVisit("x", 0, 500_000, { ...settings, eye: "L" }, cameras, limits, link);
    expect(motion.samples.some(s => s.left.x !== 0)).toBe(true);
    expect(motion.samples.every(s => s.right.x === 0 && s.right.y === 0)).toBe(true);
    for (const marker of schedule.markers) expect(marker.cameras).toEqual(["L"]);
  });

  it("refuses clipped motion or a trigger pulse outside the camera budget", () => {
    expect(() => calibrationVisit("x", 0, 500_000, settings, cameras, limits, { ...link, dv: 1 })).toThrow(/rail/);
    expect(() => calibrationVisit("x", 0, 500_000, settings, { L: { ...budget, minPulseUs: 800 }, R: budget },
      limits, link)).toThrow(/cannot expose/);
  });

  it("uses actual strobe edges and rejects missing, ambiguous or invalid frames", () => {
    const event: VisitEvent = { kind: "marker", run: 1, visit: 1, marker: 0, atUs: 503_000, frameId: 10,
      status: 0, triggerUs: 502_000, triggerEndUs: 502_500, pose: limits.pose,
      edges: { L: { riseUs: 502_030, fallUs: 502_514 } } };
    const offsetNs = 1_000_000n, atNs = offsetNs + BigInt(event.triggerEndUs) * 1000n;
    expect(matchExposure("L", event, [{ atNs }], offsetNs, settings.hz)).toEqual({
      observation: { riseUs: 502_030, fallUs: 502_514, spot: undefined },
    });
    expect(matchExposure("R", event, [{ atNs }], offsetNs, settings.hz)).toEqual({
      reason: "Missing or inconsistent exposure strobe",
    });
    expect(matchExposure("L", event, [{ atNs }, { atNs: atNs + 100n }], offsetNs, settings.hz)).toEqual({
      reason: "Ambiguous camera timestamp",
    });
    expect(matchExposure("L", event, [{ atNs, invalid: "LED is saturated" }], offsetNs, settings.hz)).toEqual({
      reason: "LED is saturated",
    });
  });
});
