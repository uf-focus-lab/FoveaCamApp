// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { describe, expect, it } from "vitest";
import { DEFAULT_VISIT_SCAN } from "@modules/multi-fovea/planner/scan";
import { TargetRoster, type TargetDefinition } from "@modules/multi-fovea/planner/targets";
import { predictedAngle, TargetPredictor } from "@modules/multi-fovea/planner/prediction";

function fixed(id: string): TargetDefinition {
  return {
    id, label: id, enabled: true, eyes: "stereo", distanceMm: null,
    location: { kind: "fixed", angle: { x: 0, y: 0 } },
    program: { kind: "object", exposureUs: 2000 },
  };
}

const tracking = {
  kind: "track",
  roi: { x: 100, y: 120, width: 40, height: 30 },
  aimOffset: { x: 0.02, y: -0.01 },
  maxAgeUs: 80_000,
  maxSpeedRadS: 1,
} as const;

describe("Multi Tracking targets", () => {
  it("records a manual eye override even when it pins the camera Auto already chose", () => {
    const roster = new TargetRoster();
    const left = { ...fixed("A"), eyes: "L" as const };
    const auto = roster.add({ ...left, autoEye: true });
    roster.sync([left]);
    expect(roster.get("A")?.autoEye).toBeUndefined();
    expect(roster.get("A")?.revision).toBe(auto.revision + 1);
  });

  it("freezes pass order, picks up unreserved edits and retires disabled targets", () => {
    const roster = new TargetRoster();
    const a = roster.add(fixed("A"));
    const b = roster.add(fixed("B"));
    const pass = roster.openPass();
    const changed = roster.update(a.id, a.revision, { label: "New name" });
    const reserved = roster.resolve(pass[0]);
    expect(reserved).toEqual(changed);
    const off = roster.update(b.id, b.revision, { enabled: false });
    roster.update(b.id, off.revision, { enabled: true });
    const beforeAdd = roster.revision;
    const c = roster.add(fixed("C"));
    expect(() => roster.reorder([b.id, a.id], beforeAdd)).toThrow(/roster revision/);
    roster.reorder([b.id, c.id, a.id]);
    expect(pass.map(t => t.id)).toEqual([a.id, b.id]);
    expect(roster.resolve(pass[1])).toBeUndefined();
    expect(roster.openPass().map(t => t.id)).toEqual([b.id, c.id, a.id]);
    roster.remove(a.id, changed.revision);
    expect(roster.resolve(pass[0])).toBeUndefined();
    expect(() => roster.add(fixed("A"))).toThrow();
    expect(reserved?.label).toBe("New name");
  });

  it("keeps accepted profiles isolated from mutable drafts and rejects conflicting edits", () => {
    const roster = new TargetRoster();
    const profile = structuredClone(DEFAULT_VISIT_SCAN);
    profile.scan_window = [0, 1];
    const a = roster.add({ ...fixed("A"), program: { kind: "ring", profile } });
    profile.scan_window[1] = 0.5;
    expect(a.program).toMatchObject({ profile: { scan_window: [0, 1] } });
    expect(() => roster.update(a.id, a.revision, {
      program: { kind: "strip", profile },
    })).toThrow(/linear pass/);
    const renamed = roster.update(a.id, a.revision, { label: "New name" });
    expect(() => roster.remove(a.id, a.revision)).toThrow(/revision/);
    expect(roster.get(a.id)).toEqual(renamed);
  });

  it("limits native tracker use independently of fixed targets", () => {
    const roster = new TargetRoster();
    for (let i = 0; i < 8; i++) roster.add({ ...fixed(String(i)), location: tracking });
    const a = roster.add(fixed("A"));
    expect(() => roster.update(a.id, a.revision, { location: tracking })).toThrow(/slot/);
    roster.remove("2", roster.get("2")!.revision);
    expect(roster.update(a.id, a.revision, { location: tracking }).location).toEqual(tracking);
  });

  it("projects from true observation time with an independent anchor, then expires and resets", () => {
    const roster = new TargetRoster();
    const a = roster.add({ ...fixed("A"), location: tracking });
    const p = new TargetPredictor();
    const first = { generation: a.generation, center: { x: 0, y: 0 } };
    p.observe(a, { ...first, status: "seeded", atUs: 0 });
    expect(p.predict(a, 20_000)).toBeUndefined();
    p.observe(a, { ...first, status: "tracked", atUs: 20_000 });
    p.observe(a, { ...first, status: "tracked", atUs: 40_000, center: { x: 0.01, y: 0 }, frameId: "wide:2" });
    expect(p.observe(a, { ...first, status: "lost", atUs: 30_000 })).toBe(false);
    const next = roster.update(a.id, a.revision, { eyes: "L" });
    const snapshot = p.snapshot(next);
    expect(snapshot?.frameId).toBe("wide:2");
    expect(p.predict(next, 60_000)).toEqual({ x: 0.04, y: -0.01 });
    expect(p.predict(next, 121_000)).toBeUndefined();
    p.observe(next, { ...first, status: "lost", atUs: 70_000 });
    expect(p.predict(next, 80_000)).toBeUndefined();
    expect(predictedAngle(next, snapshot, 60_000)).toEqual({ x: 0.04, y: -0.01 });
    const reseeded = roster.reseed(a.id, next.revision, tracking.roi);
    expect(p.observe(reseeded, { ...first, status: "tracked", atUs: 90_000 })).toBe(false);
    expect(p.predict(reseeded, 100_000)).toBeUndefined();
  });

  it("fits accelerating motion in both axes on irregular camera timestamps", () => {
    const target = new TargetRoster().add({ ...fixed("A"), location: tracking });
    const predictor = new TargetPredictor();
    const position = (t: number) => ({ x: 0.12 * t + 1.8 * t * t, y: -0.1 * t + 0.9 * t * t });
    const epochUs = 1_000_000;
    const offsets = [0, 7_000, 19_000, 31_000, 52_000, 69_000];
    for (const offsetUs of offsets) {
      const atUs = epochUs + offsetUs - (offsetUs >= 52_000 ? 3_000 : 0);
      predictor.observe(target, {
        generation: target.generation, status: "tracked", atUs, sourceUs: 4_000_000 + offsetUs,
        generatedAtUs: atUs + 12_000, center: position(offsetUs / 1e6), noiseRad: 0,
      });
    }
    expect(predictor.snapshot(target)).toMatchObject({
      atUs: 1_066_000, generatedAtUs: 1_078_000, sourceUs: 4_069_000,
    });
    const expected = position(0.109);
    const angle = predictor.predict(target, 1_106_000);
    expect(angle?.x).toBeCloseTo(expected.x + tracking.aimOffset.x, 8);
    expect(angle?.y).toBeCloseTo(expected.y + tracking.aimOffset.y, 8);
    expect(predictor.predict(target, 1_146_001)).toBeUndefined();
  });

  it("follows sustained drift smaller than the measurement noise over a fit window", () => {
    const target = new TargetRoster().add({ ...fixed("A"), location: tracking });
    const predictor = new TargetPredictor();
    const noiseRad = 1 / 3200;
    const velocity = { x: 0.002, y: -0.001 };
    for (let frame = 0; frame <= 35; frame++) {
      const t = Math.max(0, frame - 5) * 0.01;
      predictor.observe(target, {
        generation: target.generation, status: "tracked", atUs: frame * 10_000, noiseRad,
        center: { x: velocity.x * t, y: velocity.y * t },
      });
    }
    expect(predictor.snapshot(target)?.velocity.x).toBeCloseTo(velocity.x, 8);
    expect(predictor.snapshot(target)?.velocity.y).toBeCloseTo(velocity.y, 8);
    expect(predictor.predict(target, 400_000)?.x).toBeCloseTo(tracking.aimOffset.x + 0.35 * velocity.x, 8);
  });

  it("holds one-pixel diagonal jitter and drops velocity after a confirmed stop", () => {
    const target = new TargetRoster().add({ ...fixed("A"), location: tracking });
    const predictor = new TargetPredictor();
    const pixel = 1 / 3200;
    const sample = (frame: number, pixels: number) => {
      predictor.observe(target, {
        generation: target.generation, status: "tracked", atUs: frame * 10_000, noiseRad: pixel,
        center: { x: pixels * pixel, y: pixels * pixel },
      });
    };
    [0, 0, 0, 1].forEach((pixels, frame) => sample(frame, pixels));
    expect(predictor.snapshot(target)?.velocity).toEqual({ x: 0, y: 0 });
    [2, 3, 4].forEach((pixels, frame) => sample(frame + 4, pixels));
    expect(predictor.snapshot(target)?.velocity.x).toBeGreaterThan(0);
    for (let frame = 7; frame <= 11; frame++) sample(frame, 4);
    expect(predictor.predict(target, 180_000)).toEqual({
      x: tracking.aimOffset.x + 4 * pixel, y: tracking.aimOffset.y + 4 * pixel,
    });
  });

  it.each([0, 1])("stops after sustained fast travel with a %i-pixel sample deviation", deviation => {
    const target = new TargetRoster().add({ ...fixed("A"), location: tracking });
    const predictor = new TargetPredictor();
    const pixel = 1 / 3200;
    const sample = (atUs: number, pixels: number) => {
      predictor.observe(target, {
        generation: target.generation, status: "tracked", atUs, noiseRad: pixel,
        center: { x: pixels * pixel, y: -pixels * pixel },
      });
    };
    sample(0, 0);
    sample(14_000, 12);
    sample(24_000, 20);
    expect(predictor.snapshot(target)?.velocity.x).toBeGreaterThan(0.2);
    sample(35_000, 20 + deviation);
    if (deviation) expect(predictor.snapshot(target)?.velocity.x).toBeGreaterThan(0);
    else expect(predictor.snapshot(target)?.velocity).toEqual({ x: 0, y: 0 });
    sample(49_000, 20);
    sample(59_000, 20);
    expect(predictor.snapshot(target)?.velocity).toEqual({ x: 0, y: 0 });
    expect(predictor.predict(target, 100_000)).toEqual({
      x: tracking.aimOffset.x + 20 * pixel, y: tracking.aimOffset.y - 20 * pixel,
    });
  });

  it("rejects motion outside the configured velocity envelope", () => {
    const roster = new TargetRoster();
    const a = roster.add({ ...fixed("A"), location: tracking });
    const p = new TargetPredictor();
    p.observe(a, { generation: a.generation, status: "tracked", atUs: 0, center: { x: 0, y: 0 } });
    p.observe(a, { generation: a.generation, status: "tracked", atUs: 20_000, center: { x: 0.1, y: 0 } });
    expect(p.predict(a, 25_000)).toBeUndefined();
  });
});
