// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";
import { assignment, isAutoMono, setAssignment, setAutoMono, toggleEye, transferEye } from "@modules/multi-fovea/target-assignment";

function target(): TargetDefinition {
  return {
    id: "target", label: "Target", enabled: true, eyes: "stereo", autoVergence: true,
    location: { kind: "fixed", angle: { x: 0, y: 0 } }, distanceMm: null,
    program: { kind: "object", exposureUs: 2_000 },
  };
}

it("enters automatic mono from the titlebar and freezes the current eye when Auto is turned off", () => {
  const t = target();
  setAssignment(t, "mono", () => "R");
  expect(t.eyes).toBe("R");
  expect(isAutoMono(t)).toBe(true);
  toggleEye(t, "R");
  transferEye(t, "L");
  expect(t.eyes).toBe("R");
  expect(assignment(t)).toBe("mono");
  setAutoMono(t, false);
  expect(isAutoMono(t)).toBe(false);
  expect(t.eyes).toBe("R");
  expect(t.autoVergence).toBe(true);
  setAssignment(t, "mono", () => "L");
  expect(isAutoMono(t)).toBe(false);
  setAssignment(t, "off", () => "L");
  expect(t.autoVergence).toBe(false);
  setAssignment(t, "mono", () => "L");
  expect(isAutoMono(t)).toBe(true);
});

it("supports manual eye switches and transfer without turning on stereo", () => {
  const t = target();
  toggleEye(t, "R");
  expect(assignment(t)).toBe("mono");
  expect(isAutoMono(t)).toBe(false);
  expect(t.eyes).toBe("L");
  transferEye(t, "R");
  expect(assignment(t)).toBe("mono");
  expect(t.eyes).toBe("R");
  toggleEye(t, "L");
  expect(assignment(t)).toBe("stereo");
  toggleEye(t, "L");
  toggleEye(t, "R");
  expect(assignment(t)).toBe("off");
  expect(t.autoVergence).toBe(false);
  toggleEye(t, "L");
  expect(assignment(t)).toBe("mono");
  expect(isAutoMono(t)).toBe(false);
  expect(t.eyes).toBe("L");
});
