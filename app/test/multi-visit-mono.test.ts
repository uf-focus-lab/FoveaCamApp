// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { assignMonoEyes } from "@modules/multi-fovea/planner/mono";
import type { RollingField } from "@modules/multi-fovea/planner/field";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";

const tile = (id: string, eyes: TargetDefinition["eyes"], exposureUs = 2_000, autoEye = false): TargetDefinition => ({
  id, label: id, enabled: true, eyes, autoEye,
  location: { kind: "fixed", angle: { x: 0, y: 0 } }, distanceMm: null,
  program: { kind: "object", exposureUs },
});

it("uses service time within each segment and keeps a balanced previous assignment", () => {
  const heavy = tile("heavy", "L", 10_000);
  const light = tile("light", "R");
  const auto = tile("auto", "L", 8_000, true);
  const barrier = tile("stereo", "stereo");
  const after = tile("after", "L", 8_000, true);
  const roster = [heavy, light, auto, barrier, after];
  const aims = new Map();
  expect([...assignMonoEyes(roster, null, aims)]).toEqual([["auto", "R"], ["after", "L"]]);
  auto.eyes = "R";
  expect(assignMonoEyes(roster, null, aims).get(auto.id)).toBe("R");
  expect(heavy.eyes).toBe("L");
});

it("moves a tile when its assigned eye loses reach and retains it in shared coverage", () => {
  const size = { width: 1, height: 1 };
  const field: RollingField = {
    center: { x: 0, y: 0 }, focal: { x: 1, y: 1 },
    footprint: { L: size, R: size }, radii: { L: Array(8).fill(0.1), R: Array(8).fill(0.2) },
  };
  const auto = tile("auto", "L", 2_000, true);
  const aims = new Map([[auto.id, { x: 0.12, y: 0 }]]);
  expect(assignMonoEyes([auto], field, aims).get(auto.id)).toBe("R");
  auto.eyes = "R";
  aims.set(auto.id, { x: 0.099, y: 0 });
  expect(assignMonoEyes([auto], field, aims).get(auto.id)).toBe("R");
});

it("balances mono visits across the pass boundary when auto order anchors at a single stereo visit", () => {
  const before = tile("before", "L", 8_000, true);
  const barrier = tile("barrier", "stereo");
  const after = tile("after", "L", 10_000);
  const roster = [before, barrier, after];
  expect(assignMonoEyes(roster, null, new Map()).get(before.id)).toBe("L");
  expect(assignMonoEyes(roster, null, new Map(), true).get(before.id)).toBe("R");
});
