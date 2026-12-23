// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { changeProgram, defaultProgram, defaultScanAmp, defaultTarget, maxScanAmp } from "@modules/multi-fovea/planner/defaults";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";

it("starts from one object at the centre of the wide view", () => {
  const target = defaultTarget();
  expect(target).toMatchObject({ enabled: true, eyes: "stereo", program: { kind: "object" },
    location: { kind: "fixed", angle: { x: 0, y: 0 } } });
  new TargetRoster().sync([target, defaultTarget()]);
});

it("sweeps 80 % of the smaller vertical fovea field, end to end", () => {
  const foveaFov = { L: { x: 0.0484, y: 0.0366 }, R: { x: 0.0482, y: 0.0365 } };
  const amp = defaultScanAmp({ foveaFov });
  expect(2 * amp).toBeCloseTo(0.8 * 0.0365 * 180 / Math.PI, 1);
  expect(amp).toBe(0.84);
  for (const kind of ["ring", "strip"] as const)
    expect(defaultProgram(kind, { foveaFov } as never).program).toMatchObject({ kind, profile: { scan_amp: amp, scan_hz: 50 } });
  expect(defaultScanAmp(null)).toBe(0.5);
  expect(maxScanAmp({ foveaFov })).toBe(5);
  expect(maxScanAmp(null)).toBe(10);
});

it("keeps a label the operator chose across a change of program", () => {
  const target = defaultTarget();
  changeProgram(target, "strip");
  expect(target.label).toBe("2D strip");
  target.label = "Corner";
  changeProgram(target, "object");
  expect(target).toMatchObject({ label: "Corner", program: { kind: "object" } });
});
