// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Firmware-in-the-loop DAC quiescence and version, driving the real firmware
// TUs via the fovea-fw-sim harness (test/build/fovea-fw-sim). Proves:
//   a. no DAC traffic while disabled, nor while enabled with nothing queued;
//   c. VERSION reports this build's protocol version.
//
// Run UNSANDBOXED: node core/test/49-firmware-recovery.ts

import assert from "node:assert/strict";
import { once } from "node:events";
import { Device, Protocol } from "core/Controller";
import { Sim, sleep, withTimeout } from "./support/sim.ts";

const BIAS = 30000;

const sim = new Sim();
let device: InstanceType<typeof Device> | null = null;

try {
  const ptyLine = await sim.waitLine((l) => l.startsWith("pty "), 0, 5000, "pty path");
  const ptyPath = ptyLine.line.slice(4);
  console.log("49-firmware-recovery: sim up at", ptyPath);
  device = new Device(ptyPath);

  // --- c: protocol version ------------------------------------------------------
  {
    const version = await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
    assert.deepEqual(version, { ...Protocol.Version }, "firmware reports this build's protocol version");
    console.log(`49-firmware-recovery: §c VERSION ${version.major}.${version.minor}.${version.patch} OK.`);
  }

  // --- a1: NO DAC traffic while disabled -------------------------------------
  {
    const mark = sim.mark();
    await sleep(1500);
    const words = sim.dac(mark);
    assert.equal(words.length, 0, "no DAC traffic at all while system disabled");
    console.log("49-firmware-recovery: §a(disabled) no DAC traffic while disabled OK.");
  }

  // Enable with nothing queued.
  {
    assert.equal(await device.setBias(BIAS), BIAS, "bias staged while disabled");
    assert.equal((await device.enable()).enabled, true, "enable ACK");
  }

  // --- a2: NO DAC traffic while enabled with nothing queued -----------------
  {
    await sleep(150); // let the enable sequence flush before marking
    const mark = sim.mark();
    await sleep(1500);
    assert.equal(sim.dac(mark).length, 0, "no DAC traffic while enabled with nothing queued");
    console.log("49-firmware-recovery: §a(enabled) no DAC traffic while idle OK.");
  }

  await device.disable();

  // --- shutdown ---------------------------------------------------------------
  {
    device.close();
    device = null;
    const exited = once(sim.proc, "exit");
    sim.proc.stdin.write("quit\n");
    const [code] = (await withTimeout(exited, 5000, "sim exit")) as [number | null];
    assert.equal(code, 0, "sim exits 0 on quit");
    console.log("49-firmware-recovery: shutdown OK.");
  }

  console.log("49-firmware-recovery: ALL OK");
  process.exit(0);
} finally {
  device?.close();
  if (sim.proc.exitCode === null) sim.proc.kill("SIGKILL");
}
