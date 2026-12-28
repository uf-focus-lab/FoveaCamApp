// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What keeps a self-calibration of the drift from starting, in which order, and what the marker servo works with.

import { expect, it } from "vitest";
import { servoParams, startBlock } from "@modules/calibrate-drift/session";

it("refuses for the app, the mirrors, the lens, a halt and a running one, in that order", () => {
  type Start = Parameters<typeof startBlock>[0];
  const ready: Start = { ready: true, mirror: {}, field: 0.4, motion_status: null, selfCalibration: { phase: "idle" } };
  const all: Start = { ready: false, mirror: null, field: null, motion_status: { kind: "halted", text: "halted", title: "Halted" } as Start["motion_status"], selfCalibration: { phase: "searching" } };
  const seen = [];
  for (const part of ["ready", "mirror", "field", "motion_status", "selfCalibration"] as const) {
    seen.push(startBlock(all));
    Object.assign(all, { [part]: ready[part] });
  }
  expect(seen.map(b => b?.code)).toEqual(["not_ready", "not_ready", "not_ready", "halted", "busy"]);
  expect(seen.map(b => b?.message.includes("intrinsic"))).toEqual([false, false, true, false, false]);
  expect(startBlock(all)).toBeNull();
});

it("the servo knows the wide marker, the stored drift and each eye's zoom", () => {
  type Known = Parameters<typeof servoParams>[1];
  const undistort = { focal: { x: 1000, y: 1000 }, calibration: {} } as unknown as Known["triple"]["undistort"];
  const triple = { undistort, zoomOverride: null, magnification: { L: 6, R: null } } as unknown as Known["triple"];
  const known: Known = { triple, saved: { L: { x: 0.01, y: -0.02 }, R: null }, targetId: { L: 1, C: 2, R: 3 }, kp: 0.5 };
  expect(servoParams("L", known)).toEqual({
    id: 1, kp: 0.5, space: "angles", focal: { x: 1000, y: 1000 }, zoom: 6, wide: { cal: {}, id: 2 }, drift: { x: 0.01, y: -0.02 },
  });
  expect(servoParams("R", known)).toMatchObject({ id: 3, zoom: 1, drift: undefined });
  expect(servoParams("L", { ...known, triple: { ...triple, zoomOverride: 9 } }).zoom).toBe(9);
  expect(servoParams("L", { ...known, triple: { ...triple, undistort: null } })).toMatchObject({ focal: undefined, wide: undefined });
});
