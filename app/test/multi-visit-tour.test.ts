// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { describe, expect, it, vi } from "vitest";
import { DEFAULT_VISIT_SCAN } from "@modules/multi-fovea/planner/scan";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { compileStaticTour } from "@modules/multi-fovea/planner/tour";
import { staticTourLanes } from "./helpers/static-tour-lanes";
import { validateTrajectorySpec } from "@orchestrator/controller";

vi.mock("serialport", () => ({}));

const rig = { ...demoRig(), runOriginUs: 123_456, preparationUs: 25_000 };
const [object] = demoTargets(true);

function mixedPass() {
  const roster = new TargetRoster();
  roster.sync(demoTargets(true));
  return roster;
}

describe("static tour proof", () => {
  it("closes the paired path, preserves the eye masks and binds markers to frozen visits", () => {
    const roster = mixedPass();
    const { spec, labels, visits } = compileStaticTour(roster, rig);
    for (const lane of staticTourLanes(spec)) validateTrajectorySpec(lane.spec);
    expect(spec.periodUs).toBe(100_000);
    expect(spec.samples[0].tOffsetUs).toBe(0);
    expect(spec.samples.at(-1)).toEqual({ ...spec.samples[0], tOffsetUs: spec.periodUs });
    expect(spec.markers).toEqual([
      { tOffsetUs: 6_000, pulseUs: 2_000, cameras: ["L", "R"] },
      { tOffsetUs: 24_000, pulseUs: 20_000, cameras: ["L"] },
      { tOffsetUs: 78_000, pulseUs: 20_000, cameras: ["R"] },
    ]);
    roster.remove("C", 1);
    expect(labels.map(x => x.visit)).toEqual(visits.map(v => v.visit));
    expect(labels[2]).toMatchObject({ targetId: "C", label: "2D strip", revision: 1, marker: 0 });
  });

  it("uses the strip phase wait as approach time and preserves the strip clock across repeats", () => {
    const { spec, visits } = compileStaticTour(mixedPass(), rig);
    expect(spec.periodUs).toBe(100_000);
    const ring = visits[1].schedule;
    const strip = visits[2].schedule;
    expect(ring.phaseWaitUs).toBe(0);
    expect((strip.waveformUs + spec.periodUs - rig.runOriginUs) % strip.periodUs).toBe(0);
    expect(strip.startUs).toBe(ring.endUs);
    expect(strip.transferStretchUs).toBe(strip.phaseWaitUs);
  });

  it("respects right sensor recovery at the seam", () => {
    const R = { ...rig.cameras.R, readoutUs: 11_000 };
    const { spec } = compileStaticTour(mixedPass(), { ...rig, cameras: { ...rig.cameras, R } });
    const [first, last] = spec.markers.filter(marker => Array.isArray(marker.cameras) && marker.cameras.includes("R"));
    expect(spec.periodUs % 20_000).toBe(0);
    expect(first.tOffsetUs + spec.periodUs - last.tOffsetUs - last.pulseUs).toBeGreaterThanOrEqual(R.readoutUs - first.pulseUs);
    expect(spec.samples.at(-1)).toEqual({ ...spec.samples[0], tOffsetUs: spec.periodUs });
  });

  it("keeps manual bearings and holds the initial pose on an unused eye", () => {
    const roster = new TargetRoster();
    for (const hz of [50, 40]) roster.add({ ...object, id: String(hz), eyes: "R",
      program: { kind: "ring", autoTiming: false, profile: { ...DEFAULT_VISIT_SCAN, scan_hz: hz, scan_phase: Math.PI } } });
    const { spec, visits } = compileStaticTour(roster, rig);
    expect(spec.periodUs).toBe(93_000);
    expect(spec.samples.every(p => p.left.x === 0 && p.left.y === 0)).toBe(true);
    for (const { schedule } of visits) {
      expect(schedule.phaseWaitUs).toBe(0);
      expect(schedule.ringOffsetUs).toBe(schedule.periodUs / 2);
    }
  });

  it("repeats a fractional-frequency strip on the exact scan clock", () => {
    const roster = new TargetRoster();
    roster.add({ ...object, program: { kind: "strip",
      profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear", scan_hz: 187.5, scan_amp: 0.04 } } });
    const { spec } = compileStaticTour(roster, rig);
    expect(spec.periodUs % 16_000).toBe(0);
    expect(spec.markers[0].pulseUs).toBe(5_333);
  });

  it("holds the chosen order when closing an optimized static table", () => {
    const roster = new TargetRoster();
    for (const x of [.002, .004, .006]) roster.add({ ...object, id: String(x), eyes: "L", distanceMm: null,
      location: { kind: "fixed", angle: { x, y: 0 } } });
    const { spec, visits } = compileStaticTour(roster, { ...rig, autoReorder: () => true });
    expect(visits.map(v => v.target.id)).toEqual(["0.002", "0.004", "0.006"]);
    expect(spec.samples.at(-1)!.left).toEqual(spec.samples[0].left);
  });

  it("rejects moving targets and tours requiring more than eight triggers", () => {
    const roster = mixedPass();
    const target = roster.add({ ...demoTargets()[0], id: "D" });
    expect(() => compileStaticTour(roster, rig)).toThrow(/fixed/);
    roster.remove(target.id, target.revision);
    for (const id of ["E", "F", "G", "H", "I", "J"]) roster.add({
      ...object, id, program: { kind: "strip", profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear" } },
    });
    expect(() => compileStaticTour(roster, rig)).toThrow(/marker/);
  });

  it("rejects a route when its individual visits fit but the shared table is full", () => {
    const roster = new TargetRoster();
    for (let i = 0; i < 8; i++) roster.add({ ...object, id: String(i),
      program: { kind: "ring", profile: DEFAULT_VISIT_SCAN } });
    expect(() => compileStaticTour(roster, {
      ...rig, motion: { ...rig.motion, toleranceVolts: 0.0001 },
    })).toThrow(/4096/);
  });
});
