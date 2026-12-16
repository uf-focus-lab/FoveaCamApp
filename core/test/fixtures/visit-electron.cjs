// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// See the project root for the full license.
//
// Opt-in Electron regression for RX-thread deletion of N-API references.
// Keep 16 Visit status requests outstanding with async hooks and frequent GC.
// See core/test/README.md for invocation and build requirements.
"use strict";
const assert = require("node:assert/strict");
const { AsyncLocalStorage } = require("node:async_hooks");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { resolve } = require("node:path");
const { createInterface } = require("node:readline");

assert(process.versions.electron, "Run with ELECTRON_RUN_AS_NODE=1 and Electron");
assert.equal(typeof global.gc, "function", "Pass --expose-gc to Electron");
const core = require(process.env.FOVEA_SERIAL_TEST_ADDON || "core");
const { Device, Protocol } = core.Controller;
const total = 1_000_000;
const depth = 16;
const context = new AsyncLocalStorage();

async function main() {
  const sim = spawn(resolve(__dirname, "../../../test/build/fovea-fw-sim"), ["--loop-us", "50"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let device;
  let done = 0;
  let collections = 0;
  const watchdog = setTimeout(() => {
    console.error("Timeout after", done, "replies");
    sim.kill();
    process.exit(1);
  }, 180_000);
  try {
    const lines = createInterface({ input: sim.stdout });
    const [line] = await Promise.race([
      once(lines, "line"),
      once(sim, "exit").then(() => {
        throw new Error("Simulator exited before announcing its PTY");
      }),
    ]);
    assert.match(line, /^pty \/dev\//);
    device = new Device(line.slice(4));
    assert((await device.verifyVersion()).compatible);

    async function request(i) {
      const reply = await device.set(Protocol.Command.Visit, Uint8Array.of(9, 1).buffer);
      assert.equal(reply.byteLength, 64);
      const bytes = new Uint8Array(reply);
      assert.equal(bytes[0], 9);
      assert.equal(bytes[1], 1);
      assert.equal(context.getStore(), i);
      done++;
    }

    async function run(i) {
      for (; i < total; i += depth) {
        const work = context.run(i, request, i);
        if (i % 512 === 0) {
          global.gc();
          collections++;
        }
        await work;
      }
    }
    await Promise.all(Array.from({ length: depth }, (_, i) => run(i)));
    assert.equal(device.stats.inFlight, 0);
    assert.equal(done, total);
    console.log({ electron: process.versions.electron, depth, done, collections });
  } finally {
    clearTimeout(watchdog);
    try {
      device?.release();
    } finally {
      sim.kill();
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
