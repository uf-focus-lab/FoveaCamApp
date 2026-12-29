// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// JS that hung past `hostStale` sends from its overdue timers before it hears of the stop: the
// stream refuses that, and what the fault's handler sends, and takes the first command after it.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { open } from "core/Motion";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("130-stop-seen: skipped (requires openpty)");
  process.exit(0);
}

const HUNG_MS = 2000;
const sim = new Sim(["--no-dac"]);
let device: Device | null = null;
try {
  device = new Device(await sim.pty());
  await device.verifyVersion();
  await device.enable();
  const motion = open(device);
  const reached = (x: number) => () => {
    const pose = motion.poseAt(steadyNowNs());
    return [pose?.left, pose?.right].every((eye) => !!eye && Math.abs(eye.volts.x - x) < 0.1);
  };
  const told: string[] = [];
  const follow = (who: string, x: number) => {
    try {
      motion.follow("both", { volts: { x, y: 0 } });
      told.push(`${who}: taken`);
    } catch (error) {
      told.push(`${who}: ${(error as { code?: string }).code}`);
    }
  };
  follow("before", 5);
  await waitUntil(reached(5), 5000, "the first command");

  const after = new Promise<void>((resolve) => motion.onFault(({ kind }) => {
    if (kind !== "hostStale") return;
    follow("handler", 20);
    setImmediate(() => {
      follow("after", 10);
      resolve();
    });
    throw new Error("a handler that fails has still seen the stop");
  }));
  // From a setImmediate the loop runs its timers next, and only then what the stream told.
  setImmediate(() => {
    setTimeout(() => follow("timer", 20), 1);
    for (const end = performance.now() + HUNG_MS; performance.now() < end; );
  });
  await withTimeout(after, HUNG_MS + 2000, "the hostStale fault");
  assert.deepEqual(told, ["before: taken", "timer: Superseded", "handler: Superseded", "after: taken"]);
  await waitUntil(reached(10), 2000, "the command after the stop");
  await sleep(100);
  assert(reached(10)(), "something refused moves the eyes");
  motion.close();
  console.log("130-stop-seen: OK");
} finally {
  device?.close();
  sim.proc.kill("SIGKILL");
}
process.exit(0);
