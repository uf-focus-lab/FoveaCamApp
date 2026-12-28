// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What keeps a self-calibration of the drift from starting, and in which order.

import { expect, it } from "vitest";
import { startBlock } from "@modules/calibrate-drift/session";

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
