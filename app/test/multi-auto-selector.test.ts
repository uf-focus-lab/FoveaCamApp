// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { reactive, toRaw } from "vue";
import { AutoSelector } from "@modules/multi-fovea/auto-selector";
import { steeringField } from "@modules/multi-fovea/planner/field";
import { rigTargets, type RollingScanDefaults } from "@modules/multi-fovea/planner/defaults";
import { TargetRoster, type TargetDefinition } from "@modules/multi-fovea/planner/targets";

const frame = { width: 1440, height: 1080 };
const field = steeringField(frame, { x: 720, y: 540 }, { x: 3200, y: 3200 },
  { L: frame, R: frame }, { L: p => p, R: p => p }, 170);
const scan = { ring: { scan_amp: 1, scan_hz: 25 }, strip: { scan_amp: 1, scan_hz: 50 } };
const defaults: RollingScanDefaults = { stereo: scan, L: scan, R: scan };
const ctx = { field, frame, tracks: [], defaults, stereo: true, baseHz: 50, reseed: vi.fn() };
const ring = { kind: "ring", id: 1, x: 720, y: 540, angleDeg: 0 } as const;
const strip = { kind: "strip", id: 2, x: 850, y: 540, angleDeg: 30 } as const;

it("tracks moving emitters without restarting the tour or overwriting per-target controls", () => {
  const selector = new AutoSelector();
  const targets = reactive<TargetDefinition[]>([]);
  selector.update(targets, [ring, strip], ctx);
  const [a, b] = targets;
  expect(a).toMatchObject({ autoSelected: true, eyes: "stereo", program: {
    profile: { scan_hz: 50, scan_phase: 0, scan_amp: .5 } } });
  expect(a.autoVergence).toBeFalsy();
  expect(b.autoVergence).toBe(true);
  expect(b.program).toMatchObject({ autoAxis: true, profile: { scan_axis_deg: 30 } });
  if (a.program.kind === "object" || b.program.kind === "object") throw new Error("Expected scans");
  const roster = new TargetRoster();
  roster.sync(toRaw(targets));
  selector.update(targets, [{ ...strip, x: 855 }, ring], ctx);
  roster.sync(toRaw(targets));
  expect(roster.revision).toBe(1);
  a.frequencyOverride = true;
  a.amplitudeOverride = true;
  Object.assign(a.program.profile, { scan_hz: 40, scan_amp: .31, scan_phase: .25 });
  targets.forEach(t => selector.tune(t, 35, defaults));
  selector.update(targets, [ring, strip], ctx);
  expect(a.program.profile).toMatchObject({ scan_hz: 40, scan_amp: .31, scan_phase: .25 });
  expect(b.program.profile.scan_hz).toBe(35);
  selector.update(targets, [strip], ctx);
  expect(targets.map(t => t.id)).toEqual([b.id]);
});

it("supports a 200 Hz base rate with amplitudes scaled to the scan defaults", () => {
  const selector = new AutoSelector();
  const targets: TargetDefinition[] = [];
  selector.update(targets, [ring, strip], { ...ctx, baseHz: 200 });
  expect(targets[0].program).toMatchObject({ profile: { scan_hz: 200, scan_amp: .12 } });
  expect(targets[1].program).toMatchObject({ profile: { scan_hz: 200, scan_amp: .25 } });
  selector.tune(targets[0], 200);
  expect(targets[0].program).toMatchObject({ profile: { scan_hz: 200, scan_amp: .02 } });
});

it("retunes adopted automatic amplitudes and preserves manual values", () => {
  const targets: TargetDefinition[] = [];
  new AutoSelector().update(targets, [ring, { ...ring, id: 3, x: 830 }], ctx);
  const manual = targets[1];
  if (manual.program.kind !== "ring") throw new Error("Expected ring scan");
  manual.program.profile.scan_amp = .31;
  manual.amplitudeOverride = true;

  const adopted = structuredClone(targets);
  const selector = new AutoSelector();
  adopted.forEach(target => selector.tune(target, 50, defaults));
  expect(adopted).toEqual(targets);
  adopted.forEach(target => selector.tune(target, 40, defaults));
  expect(adopted[0].program).toMatchObject({ profile: { scan_hz: 40, scan_amp: .62 } });
  expect(adopted[1].program).toMatchObject({ profile: { scan_hz: 40, scan_amp: .31 } });
});

it("caps manual amplitudes when the base rate increases and leaves smaller overrides in place", () => {
  const selector = new AutoSelector();
  const targets: TargetDefinition[] = [];
  selector.update(targets, [ring, strip], { ...ctx, baseHz: 10 });
  const [first, second] = targets;
  if (first.program.kind !== "ring" || second.program.kind !== "strip") throw new Error("Expected scans");
  first.amplitudeOverride = second.amplitudeOverride = true;
  first.program.profile.scan_amp = .84;
  second.program.profile.scan_amp = .2;
  for (const target of targets) selector.tune(target, 200, defaults);
  expect(first.program.profile).toMatchObject({ scan_hz: 200, scan_amp: .12 });
  expect(second.program.profile).toMatchObject({ scan_hz: 200, scan_amp: .2 });
});

it("retains manual scans, avoids duplicates and assigns a reachable mono camera", () => {
  const selector = new AutoSelector();
  const manual = rigTargets()[1];
  const targets = [manual];
  selector.update(targets, [ring, strip], { ...ctx, stereo: false });
  expect(targets).toHaveLength(2);
  expect(targets[1]).toMatchObject({ eyes: "R", autoEye: true, program: { kind: "strip" } });
  expect(targets[1].autoVergence).toBeFalsy();
  selector.clear(targets);
  expect(targets).toEqual([manual]);
});

it("rearms a lost tracker at the same seed only when the emitter is visible again", () => {
  const selector = new AutoSelector();
  const targets: TargetDefinition[] = [];
  selector.update(targets, [ring], ctx);
  const lost = { ...ctx, reseed: vi.fn(), tracks: [{ id: targets[0].id, status: "lost" as const,
    angle: null, ageMs: 10, reason: "Tracking lost", bbox: null }] };
  selector.update(targets, [{ ...ring, missed: 1 }], lost);
  expect(lost.reseed).not.toHaveBeenCalled();
  selector.update(targets, [ring], lost);
  selector.update(targets, [ring], lost);
  expect(lost.reseed).toHaveBeenCalledTimes(1);
});

it("reattaches to a live roster without duplicating or stranding its auto tiles", () => {
  const targets: TargetDefinition[] = [];
  new AutoSelector().update(targets, [ring, strip], ctx);
  const previous = targets[0];
  const selector = new AutoSelector();
  selector.update(targets, [], ctx);
  const rediscovered = { ...ring, id: 7 };
  for (let i = 0; i < 5; i++) selector.update(targets, [rediscovered], ctx);
  expect(targets).toEqual([previous]);
  selector.update(targets, [], ctx);
  expect(targets).toEqual([]);
});

it("rebinds existing targets when detector IDs are allocated again on a new run", () => {
  const targets: TargetDefinition[] = [];
  const selector = new AutoSelector();
  selector.update(targets, [ring, strip], ctx);
  const [first, second] = targets;

  selector.resetBindings();
  selector.update(targets, [{ ...ring, id: strip.id }, { ...strip, id: ring.id }], ctx);
  expect(targets[0]).toBe(first);
  expect(targets[1]).toBe(second);
  expect(targets).toHaveLength(2);
});
