// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A tracked target steers a mirror without JavaScript: test-track -> servo ->
// mirror-out -> the motion stream, on the fake controller. The loop converges with the
// JS thread blocked, a stale sample moves nothing, a refused aim starts again from the
// mirror, ten misses end a run, and a halt ends the link for good. Prints the age of a
// sample when the stream takes its aim, natively and through the JS loop it replaced.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import * as Graph from "core/Graph";
import { open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("116-servo-path: skipped (requires openpty)");
  process.exit(0);
}

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const motion = open(device);
const VOLTS_PER_RAD = 340;
const linear = (k: number) => ({ x: [0, 0, 0, 0, 0, 0, 0, k, 0, 0], y: [0, 0, 0, 0, 0, 0, 0, 0, k, 0] });
const model = { a2v: linear(VOLTS_PER_RAD), v2a: linear(1 / VOLTS_PER_RAD) };
motion.setCalibration({ id: "servo", eyeModels: [model, model] });

type Params = Record<string, unknown>;
const servo: Params = { gains: { kp: 0.5, ki: 0, kd: 0 }, goal: { x: 100, y: 50 }, radPerPx: { x: 1e-3, y: 1e-3 } };
const seen: Params = { hz: 60, latencyMs: 8, goal: { x: 100, y: 50 }, target: { x: 0.03, y: -0.01 } };
const out: Params = {};
const describe = () => ({
  nodes: {
    track: { kind: "test-track", inputs: [], params: { ...seen } },
    servo: { kind: "servo", inputs: ["track"], params: { ...servo } },
    out: { kind: "mirror-out", inputs: ["servo"], params: { ...out } },
  },
}) as unknown as Graph.Description;
Graph.apply("test", describe());
const patch = (id: string, held: Params, change: Params) => assert(Graph.patch("test", id, Object.assign(held, change)));
const angleAt = (at = steadyNowNs()) => motion.poseAt(at)!.left!.angles!;
const off = () => Math.hypot(angleAt().x - (seen.target as { x: number }).x, angleAt().y - (seen.target as { y: number }).y);
/** Blocks this thread: only native threads can move the mirror meanwhile. */
const block = (ms: number) => {
  for (const until = performance.now() + ms; performance.now() < until;);
};
const quantiles = (ages: number[]) => {
  const sorted = [...ages].sort((a, b) => a - b);
  return `median ${sorted[sorted.length >> 1]!.toFixed(2)} ms, p99 ${sorted[Math.floor(sorted.length * 0.99)]!.toFixed(2)} ms (${sorted.length})`;
};

try {
  const results: Graph.ServoResult[] = [];
  const commands: Graph.MirrorOutResult[] = [];
  const untap = [Graph.tap<Graph.ServoResult>("servo", (r) => results.push(r)), Graph.tap<Graph.MirrorOutResult>("out", (r) => commands.push(r))];
  const unpose = [motion.linkPose("L", "servo"), motion.linkPose("L", "track")];
  let unlink = motion.linkSetpoint("L", "out");
  motion.follow("both", { volts: { x: 0, y: 0 } });
  await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");

  // ---- off until it runs ----
  await sleep(200);
  assert(results.length > 5 && results.every((r) => !r.stepped && r.run === 0), "a servo that is off reports and holds");
  assert.equal(commands.length, 0);

  // ---- converges with JavaScript blocked ----
  patch("servo", servo, { run: 1, from: { x: 0, y: 0 } });
  block(1500);
  assert(off() < 5e-4, `within ${off()} rad of the target`);
  await sleep(100);
  const last = results.at(-1)!;
  assert(last.run === 1 && last.found && last.steering && last.used > 50 && Math.hypot(last.errorPx!.x, last.errorPx!.y) < 1, JSON.stringify(last));

  const report = Graph.report();
  const edges = (id: string) => report.find((r) => r.id === id)!.inputs.map((i) => `${i.from}:${i.port} ${i.transport}`).sort();
  assert.deepEqual(edges("servo"), ["controller:pose/L native", "track:track native"]);
  assert.deepEqual(edges("out"), ["servo:aim native"]);
  assert.deepEqual(edges("controller"), ["out:setpoint/L native"]);

  // ---- a stale sample moves nothing ----
  patch("out", out, { maxAgeMs: 5 });
  await sleep(50);
  const sent = commands.filter((c) => c.ageMs !== undefined).length;
  await sleep(200);
  assert.equal(commands.filter((c) => c.ageMs !== undefined).length, sent, "nothing older than 5 ms is acted on");
  const named = [];
  for (let i = 0; i < 40; i++) await sleep(5), named.push(Graph.report().find((r) => r.id === "out")!.error);
  assert(named.filter((error) => !error?.startsWith("stale")).length < 4, `not starved between two frames: ${named.join("; ")}`);
  patch("out", out, { maxAgeMs: 200 });
  await waitUntil(() => !Graph.report().find((r) => r.id === "out")!.error, 1000, "fresh again");

  // ---- a target out of reach: refused, and back at once when it returns ----
  patch("track", seen, { target: { x: 2, y: 0 } });
  await waitUntil(() => results.at(-1)!.refused === "Range", 5000, "refused");
  await sleep(500);
  assert(results.at(-1)!.aim.x < 200 / VOLTS_PER_RAD + 0.01, `no wind-up: aim ${results.at(-1)!.aim.x}`);
  patch("track", seen, { target: { x: 0.25, y: 0 } });
  await waitUntil(() => off() < 5e-4, 2000, "back in range");
  assert.equal(results.at(-1)!.refused, undefined);

  // ---- ten misses end the run ----
  patch("track", seen, { found: false });
  await waitUntil(() => results.at(-1)!.lost, 2000, "lost");
  const held = angleAt();
  patch("track", seen, { found: true, target: { x: 0, y: 0 } });
  await sleep(200);
  assert(Math.abs(angleAt().x - held.x) < 1e-6, "a lost eye holds");

  // ---- a halt ends the link for good ----
  patch("servo", servo, { run: 2, from: undefined });
  await waitUntil(() => off() < 1e-3, 4000, "steering again");
  motion.halt();
  patch("track", seen, { target: { x: 0.1, y: 0.1 } });
  await sleep(300);
  assert(Math.hypot(angleAt().x, angleAt().y) < 1e-3, "halted at rest");
  unlink();
  motion.follow("both", { volts: { x: 0, y: 0 } });
  unlink = motion.linkSetpoint("L", "out");
  patch("servo", servo, { run: 3, from: { x: 0, y: 0 } });
  await waitUntil(() => off() < 1e-3, 4000, "a new link steers again");

  // ---- how old a sample is when the stream takes its aim ----
  const load = setInterval(() => block(6), 16);
  patch("track", seen, { latencyMs: 0 }); // the path alone
  await sleep(100);
  commands.length = 0;
  await sleep(5000);
  const native = commands.flatMap((c) => c.ageMs ?? []);
  unlink();
  const js: number[] = [];
  let aim = angleAt();
  untap.push(Graph.tap<{ center: { x: number; y: number }; stampNs: bigint }>("track", ({ center, stampNs }) => {
    const at = motion.poseAt(stampNs)?.left?.angles;
    if (!at) return;
    const step = (goal: number, now: number) => now + Math.max(-0.005, Math.min(0.005, 0.5 * (goal - now)));
    aim = { x: step(at.x + (center.x - 100) * 1e-3, aim.x), y: step(at.y + (center.y - 50) * 1e-3, aim.y) };
    motion.follow("L", { angles: aim });
    js.push(Number(steadyNowNs() - stampNs) / 1e6);
  }));
  await sleep(5000);
  clearInterval(load);
  console.log(`  result -> command: native ${quantiles(native)}; through a JS loop busy 6 of 16 ms, ${quantiles(js)}`);
  assert(native.length > 200, `${native.length} native commands`);

  // ---- a node being read cannot go before its reader ----
  for (const end of [...untap, ...unpose]) end();
  Graph.apply("test", {});
  assert.deepEqual(Graph.report().filter((r) => ["track", "servo", "out"].includes(r.id)), []);
  console.log("OK: a tracked target steers the mirror natively; stale, refused, lost and halted all hold");
} finally {
  Graph.apply("test", {});
  motion.close();
  device.close();
  await fake.stop();
}
process.exit(0);
