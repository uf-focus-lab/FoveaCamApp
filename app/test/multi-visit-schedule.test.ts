// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { describe, expect, it } from "vitest";
import { DEFAULT_VISIT_SCAN, type VisitScan } from "@modules/multi-fovea/planner/scan";
import { scheduleVisit } from "@modules/multi-fovea/planner/schedule";

function profile(patch: Partial<VisitScan> = {}): VisitScan {
  return { ...DEFAULT_VISIT_SCAN, scan_window: [0, 1], ...patch };
}

const camera = { minPulseUs: 10, maxPulseUs: 100_000, maxFps: 100, readoutUs: 10_000, overlap: true, guardUs: 0 };
const base: Parameters<typeof scheduleVisit>[0] = {
  eyes: "stereo", program: { kind: "object", exposureUs: 2_000 },
  runOriginUs: 0, entryUs: 6_000, exitUs: 2_000, bankFreeUs: 0, previousEndUs: 0,
  preparationUs: 0, previous: {}, cameras: { L: camera, R: camera },
};

describe("finite visit timing", () => {
  it("schedules unequal stereo widths separately and budgets each camera against its marker", () => {
    const program = { kind: "object", exposureUs: 2_000, rightExposureUs: 5_000 } as const;
    const schedule = scheduleVisit({
      ...base, program, previous: { R: { triggerUs: 1_000, endUs: 6_000 } },
      cameras: { L: { ...camera, timedUs: 2_000 }, R: { ...camera, timedUs: 5_000 } },
    });
    expect(schedule.waveformUs).toBe(7_000);
    expect(schedule.markers).toEqual([
      { cameras: ["L"], tOffsetUs: 6_000, pulseUs: 2_000 },
      { cameras: ["R"], tOffsetUs: 10_000, pulseUs: 5_000 },
    ]);
    expect(schedule.nextPrevious).toEqual({ L: { triggerUs: 7_000, endUs: 9_000 }, R: { triggerUs: 11_000, endUs: 16_000 } });
    expect(schedule.endUs).toBe(18_000);
    expect(scheduleVisit({ ...base, program, eyes: "R" }).markers[0].pulseUs).toBe(5_000);
    expect(scheduleVisit({ ...base, program, eyes: "L" }).markers[0].pulseUs).toBe(2_000);
    expect(scheduleVisit({ ...base, program: { ...program, rightExposureUs: 2_000 } }).markers).toEqual(
      [{ cameras: ["L", "R"], tOffsetUs: 6_000, pulseUs: 2_000 }],
    );
    expect(() => scheduleVisit({ ...base, program, cameras: { L: camera, R: { ...camera, maxPulseUs: 4_000 } } }))
      .toThrow("R exposure outside camera limits");
  });

  it("keeps strip visits on their phase grid across a mixed pass", () => {
    const a = scheduleVisit(base);
    const b = scheduleVisit({ ...base, eyes: "L", program: { kind: "ring", profile: profile() }, previousEndUs: a.endUs, previous: a.nextPrevious });
    const c = scheduleVisit({
      ...base, eyes: "R", previousEndUs: b.endUs, previous: b.nextPrevious,
      program: { kind: "strip", profile: profile({ scan_mode: "linear" }) },
    });
    expect([a.endUs, b.endUs, c.endUs]).toEqual([10_000, 54_000, 82_000]);
    expect(c.nextPrevious).toEqual({
      L: { triggerUs: 24_000, endUs: 44_000 },
      R: { triggerUs: 60_000, endUs: 80_000 },
    });
    const next = scheduleVisit({ ...base, previousEndUs: c.endUs, previous: c.nextPrevious });
    expect(next.startUs).toBe(c.endUs);
  });

  it("charges preparation and camera recovery concurrently without ring phase alignment", () => {
    const v = scheduleVisit({
      ...base, program: { kind: "ring", profile: profile({ scan_phase: Math.PI }) },
      runOriginUs: 1_000, previousEndUs: 20_000, bankFreeUs: 12_000, preparationUs: 10_000,
      previous: { L: { triggerUs: 19_000, endUs: 20_000 } },
    });
    expect(v).toMatchObject({
      planAtUs: 12_000, startUs: 22_000, waveformUs: 36_000,
      preparationWaitUs: 2_000, cameraWaitUs: 0, phaseWaitUs: 0,
    });
    expect(v.markers[0].tOffsetUs).toBe(14_000);
  });

  it("uses the gap between the previous endpoint and the next aligned strip as its approach", () => {
    const input = {
      ...base, exitUs: 6_000, previousEndUs: 11_000, bankFreeUs: 2_000, preparationUs: 3_000,
      program: { kind: "strip" as const, profile: profile({ scan_mode: "linear", scan_phase: Math.PI }) },
    };
    const visit = scheduleVisit({ ...input, stretchTransfer: true });
    expect(visit).toMatchObject({ directHandoff: false, startUs: 11_000, planAtUs: 8_000,
      waveformUs: 30_000, entryUs: 19_000, phaseWaitUs: 13_000, transferStretchUs: 13_000 });
    expect(visit.nextPrevious).toEqual(scheduleVisit(input).nextPrevious);
  });

  it("keeps the release guard on a fixed object and a finite braking tail on a moving target", () => {
    const fixed = scheduleVisit({ ...base, stationaryObject: true, exitUs: 6_000 });
    expect(fixed.endUs - fixed.nextPrevious.L!.endUs).toBe(2_000);
    const early = scheduleVisit({ ...base, stationaryObject: true, triggerDelayUs: -2500 });
    expect(early.exitUs).toBe(2_000);
    const tolerant = scheduleVisit({ ...base, stationaryObject: true, strobeToleranceUs: 5_000 });
    expect(tolerant.endUs - tolerant.nextPrevious.L!.endUs).toBe(6_000);
    const moving = scheduleVisit({ ...base, exitUs: 6_000 });
    expect(moving.endUs - moving.nextPrevious.L!.endUs).toBe(6_000);
  });

  it("keeps the next shutter clear of an early handoff even on disjoint cameras", () => {
    const visit = scheduleVisit({
      ...base, eyes: "R", entryUs: 2_000, previousEndUs: 26_000, handoffUs: 15_000, previousCloseUs: 20_000,
      previous: { L: { triggerUs: 10_000, endUs: 20_000 } },
    });
    expect(visit).toMatchObject({ directHandoff: true, startUs: 15_000, waveformUs: 22_000,
      markers: [{ tOffsetUs: 7_000, pulseUs: 2_000, cameras: ["R"] }] });
  });

  it("extends a short entry rather than giving up an available moving splice", () => {
    const visit = scheduleVisit({
      ...base, eyes: "R", entryUs: 1_000, previousEndUs: 26_000, handoffUs: 19_000, previousCloseUs: 20_000,
      previous: { L: { triggerUs: 10_000, endUs: 20_000 } },
    });
    expect(visit).toMatchObject({ directHandoff: true, startUs: 19_000, waveformUs: 22_000, entryUs: 3_000 });
  });

  it("reserves the full readout delay when overlap is unavailable", () => {
    const previous = { L: { triggerUs: 1_000, endUs: 21_000 } };
    const input = { ...base, previous, previousEndUs: 22_000 };
    expect(scheduleVisit(input).waveformUs).toBe(29_000);
    const noOverlap = { ...camera, overlap: false, readoutUs: 10_000.2, guardUs: 20 };
    expect(scheduleVisit({ ...input, cameras: { L: noOverlap, R: camera } }).waveformUs).toBe(31_021);
    expect(scheduleVisit({ ...input, eyes: "R" }).waveformUs).toBe(28_000);
  });

  it("starts 200 Hz rings as soon as the assigned cameras have recovered", () => {
    const options = {
      ...base, cameras: { L: camera, R: { ...camera, maxFps: 29, readoutUs: 42_003, overlap: false, guardUs: 700 } },
      program: { kind: "ring" as const, profile: profile({ scan_hz: 200 }) },
    };
    const first = scheduleVisit(options);
    expect(first.periodUs).toBe(5_000);
    expect(first.nextPrevious.R).toEqual({ triggerUs: 8_500, endUs: 13_500 });
    const repeat = { ...options, previous: first.nextPrevious, previousEndUs: first.endUs };
    expect(scheduleVisit(repeat).nextPrevious.R).toEqual({ triggerUs: 56_203, endUs: 61_203 });
    expect(scheduleVisit({ ...repeat, eyes: "L" }).nextPrevious.L).toEqual({ triggerUs: 26_500, endUs: 31_500 });
  });

  it("quantizes fractional slots from the origin after millions of missed cycles", () => {
    const scan_hz = 137.23, phase = 0.25, triggerDelayUs = 5_350;
    const runOriginUs = 1_700_000_000_000_000;
    const period = 1e6 / scan_hz;
    const options = { ...base, eyes: "L" as const, runOriginUs, triggerDelayUs, program: {
      kind: "strip" as const, profile: profile({ scan_mode: "linear", scan_hz, scan_phase: phase * 2 * Math.PI }),
    } };
    const slot = (cycle: number) => runOriginUs + Math.round((cycle + phase) * period);
    for (const cycle of [1, 1_000, 1_000_000, 10_000_000]) {
      const previousEndUs = slot(cycle) - base.entryUs;
      expect(scheduleVisit({ ...options, previousEndUs }).nextPrevious.L!.triggerUs).toBe(slot(cycle) + triggerDelayUs);
      expect(scheduleVisit({ ...options, previousEndUs: previousEndUs + 1 }).nextPrevious.L!.triggerUs)
        .toBe(slot(cycle + 1) + triggerDelayUs);
    }
  });

  it("rejects incompatible camera timing inside a visit without silently altering the profile", () => {
    const limits = { L: { ...camera, timedUs: 2_000 }, R: camera };
    expect(() => scheduleVisit({ ...base, cameras: limits, program: { kind: "ring", profile: profile() } })).toThrow(/Timed/);
    expect(scheduleVisit({ ...base, cameras: limits, eyes: "R", program: { kind: "ring", profile: profile() } }).periodUs).toBe(20_000);
  });
});

it("keeps the complete exposed turn within periodic motion under calibrated and manual timing", () => {
  const program = { kind: "ring", autoTiming: true, profile: profile({ scan_window: [.1, .8] }) } as const;
  const automatic = scheduleVisit({ ...base, program, triggerDelayUs: 5350 });
  expect(automatic.markers).toEqual([{ tOffsetUs: 19_350, pulseUs: 20_000, cameras: ["L", "R"] }]);
  expect(automatic.phaseWaitUs).toBe(0);
  expect(automatic.endUs - automatic.exitUs - automatic.startUs).toBe(47_350);
  const manual = scheduleVisit({ ...base, triggerDelayUs: -2500, program: { ...program, autoTiming: false,
    ringMarginUs: 3500, profile: profile() } });
  expect(manual.markers[0]).toMatchObject({ tOffsetUs: 9500, pulseUs: manual.periodUs });
  expect(manual.startUs + manual.markers[0].tOffsetUs).toBe(manual.waveformUs - 2500);
});

it("keeps a single complete linear sweep when the shutter closes during braking", () => {
  const v = scheduleVisit({ ...base, triggerDelayUs: 5350, program: { kind: "strip",
    autoTiming: true, profile: profile({ scan_mode: "linear" }) } });
  expect(v.markers[0]).toMatchObject({ tOffsetUs: 11_350, pulseUs: 20_000 });
});

it("uses the modeled lead and brakes at shutter close for calibrated automatic rings", () => {
  const program = { kind: "ring", autoTiming: true, profile: profile() } as const;
  const timing = { triggerDelayUs: 5350, kinetics: { ringLeadUs: 3000 } };
  const uncalibrated = scheduleVisit({ ...base, program, triggerDelayUs: timing.triggerDelayUs });
  const modeled = scheduleVisit({ ...base, program, ...timing });
  expect(modeled.waveformUs - modeled.startUs - modeled.entryUs).toBe(3000);
  expect(modeled.markers[0]).toMatchObject({ tOffsetUs: 14_350, pulseUs: 20_000 });
  expect(modeled.endUs - modeled.exitUs).toBe(modeled.nextPrevious.L!.endUs);
  expect(modeled.endUs - modeled.nextPrevious.L!.endUs).toBe(base.exitUs);
  expect(uncalibrated.waveformUs - modeled.waveformUs).toBe(5_000);
  expect(uncalibrated.endUs - modeled.endUs).toBe(13_000);
  expect(scheduleVisit({ ...base, program, ...timing, exitUs: 100 }).exitUs).toBe(2_000);

  const manual = { ...program, autoTiming: false, ringMarginUs: 3500 };
  expect(scheduleVisit({ ...base, program: manual, ...timing })).toEqual(scheduleVisit({ ...base, program: manual, triggerDelayUs: timing.triggerDelayUs }));
  expect(scheduleVisit({ ...base, objectSettleUs: 8000, ...timing })).toEqual(scheduleVisit({ ...base, objectSettleUs: 8000, triggerDelayUs: timing.triggerDelayUs }));
  const strip = { ...program, kind: "strip", profile: profile({ scan_mode: "linear" }) } as const;
  expect(scheduleVisit({ ...base, program: strip, ...timing })).toEqual(
    scheduleVisit({ ...base, program: strip, triggerDelayUs: timing.triggerDelayUs }));
});

it("changes the tangent join bearing independently of the shutter deadline", () => {
  const program = { kind: "ring", autoTiming: true, profile: profile({ scan_phase: Math.PI / 2 }) } as const;
  const input = { ...base, program, runOriginUs: 1000, triggerDelayUs: 5350,
    kinetics: { ringLeadUs: 3000 }, ringJoinPhaseUs: 2500 };
  const visit = scheduleVisit(input);
  expect(visit).toMatchObject({ ringOffsetUs: 5_500, waveformUs: 10_000 });
  const joinUs = visit.startUs + visit.entryUs - visit.waveformUs + visit.ringOffsetUs;
  expect((joinUs % visit.periodUs + visit.periodUs) % visit.periodUs).toBe(input.ringJoinPhaseUs);
  expect(visit.nextPrevious.L!.triggerUs - visit.waveformUs).toBe(input.triggerDelayUs);
  expect(scheduleVisit({ ...input, ringJoinPhaseUs: -17_500 })).toEqual(visit);
  const defaultJoin = scheduleVisit({ ...input, ringJoinPhaseUs: undefined });
  expect(defaultJoin).toMatchObject({ ringOffsetUs: 5_000, waveformUs: 10_000 });
  expect(visit.nextPrevious).toEqual(defaultJoin.nextPrevious);
  const limitedJoin = scheduleVisit({ ...input, ringJoinPhaseUs: 18_500 });
  expect(limitedJoin.startUs).toBe(input.runOriginUs);
  expect(limitedJoin.nextPrevious).toEqual(defaultJoin.nextPrevious);
});
