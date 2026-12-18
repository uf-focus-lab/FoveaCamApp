// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Strobe polarity on the V0.1 controller board. `Board::camera[].strobe`
// reads camera Line2, an open-drain ExposureActive output that pulls the
// Teensy-pulled-up line LOW while the camera exposes
// (`Board::STROBE_ACTIVE_LEVEL = LOW`). Proves that all three strobe lines
// (C, L, R) idle at the released level (HIGH) once the firmware is up.
//
// Sim support (test/fw-sim/main.cpp): `read <C|L|R>` probes a strobe pin's
// live level.
//
// Run UNSANDBOXED: node core/test/50-strobe-polarity.ts

import assert from "node:assert/strict";
import { once } from "node:events";
import { Device } from "core/Controller";
import { Sim, withTimeout } from "./support/sim.ts";

const sim = new Sim();
let device: InstanceType<typeof Device> | null = null;

try {
  const ptyLine = await sim.waitLine((l) => l.startsWith("pty "), 0, 5000, "pty path");
  device = new Device(ptyLine.line.slice(4));
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");

  const [center, left, right] = await Promise.all([
    sim.strobeLevel("C"),
    sim.strobeLevel("L"),
    sim.strobeLevel("R"),
  ]);
  assert.equal(center, 1, "center strobe idles HIGH (released, pull-up)");
  assert.equal(left, 1, "left strobe idles HIGH (released)");
  assert.equal(right, 1, "right strobe idles HIGH (released)");

  device.close();
  device = null;
  const exited = once(sim.proc, "exit");
  await sim.ctl("quit");
  const [code] = (await withTimeout(exited, 5000, "sim exit")) as [number | null];
  assert.equal(code, 0, "sim exits 0 on quit");

  console.log("50-strobe-polarity: C/L/R strobe lines idle at the released level OK");
  process.exit(0);
} finally {
  device?.close();
  if (sim.proc.exitCode === null) sim.proc.kill("SIGKILL");
}
