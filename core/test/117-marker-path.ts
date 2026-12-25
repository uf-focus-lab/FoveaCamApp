// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A marker steers its mirror without JavaScript: test-marker -> marker-servo ->
// mirror-out -> the motion stream, on the fake controller. A
// halt ends the link, a pin holds the eye, a marker that is gone brings it back, and
// `marker-aim` points both eyes at the wide camera's marker.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import * as Graph from "core/Graph";
import { open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("117-marker-path: skipped (requires openpty)");
  process.exit(0);
}

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const motion = open(device);
const VOLTS_PER_RAD = 340;
const linear = (k: number) => ({ x: [0, 0, 0, 0, 0, 0, 0, k, 0, 0], y: [0, 0, 0, 0, 0, 0, 0, 0, k, 0] });
const FOCAL = 1000;
const model = { a2v: linear(VOLTS_PER_RAD), v2a: linear(1 / VOLTS_PER_RAD) };
motion.setCalibration({ id: "marker", eyeModels: [model, model] });

type P = { x: number; y: number };
type Params = Record<string, unknown>;
const EYE = { x: 200, y: 150 };
const eye: Params = { hz: 60, latencyMs: 5, goal: EYE, target: { x: 0.03, y: -0.01 } };
// The wide camera looks straight ahead: its marker stands where nothing turns.
const wide: Params = { hz: 60, latencyMs: 5, goal: { x: 720, y: 540 }, target: { x: 0, y: 0 } };
const servo: Params = { id: 7, kp: 40 };
const mat = (values: number[], shape: number[]) => Object.assign(new Float64Array(values), { shape, channels: 1 });
const cal = { sensor_size: { width: 1440, height: 1080 }, camera_matrix: mat([FOCAL, 0, 700, 0, FOCAL, 560, 0, 0, 1], [3, 3]), dist_coeffs: mat([0, 0, 0, 0, 0], [1, 5]) };
const nodes = (): Record<string, object> => ({
  eye: { kind: "test-marker", inputs: [], params: { ...eye } },
  wide: { kind: "test-marker", inputs: [], params: { ...wide } },
  servo: { kind: "marker-servo", inputs: ["eye", "wide"], params: { ...servo } },
  out: { kind: "mirror-out", inputs: ["servo"], params: {} },
});
const apply = (more: Record<string, object> = {}) => Graph.apply("test", { nodes: { ...nodes(), ...more } } as unknown as Graph.Description);
const patch = (id: string, held: Params, change: Params) => assert(Graph.patch("test", id, Object.assign(held, change)));
const pose = (side: "left" | "right" = "left") => motion.poseAt(steadyNowNs())![side]!;
const off = (want: P, at: P) => Math.hypot(want.x - at.x, want.y - at.y);
const block = (ms: number) => {
  for (const until = performance.now() + ms; performance.now() < until;);
};
const target = () => eye.target as P;

try {
  apply();
  const results: { run: number; seen: boolean; at: P; limited: boolean; refused?: string }[] = [];
  const untap = Graph.tap<(typeof results)[number]>("servo", (r) => results.push(r));
  const unpose = [motion.linkPose("L", "servo"), motion.linkPose("L", "eye")];
  let unlink = motion.linkSetpoint("L", "out");
  motion.follow("R", { volts: { x: 0, y: 0 } });

  // ---- volts: converges with JavaScript blocked ----
  block(1500);
  assert(off(target(), pose().angles!) < 5e-4, `volts: ${off(target(), pose().angles!)} rad off`);
  await sleep(50);
  assert(results.at(-1)!.seen && !results.at(-1)!.limited);
  assert.deepEqual(Graph.report().find((r) => r.id === "servo")!.inputs.map((i) => i.transport), ["native", "native", "native"]);

  // ---- a pin holds; the servo goes on from it ----
  patch("servo", servo, { hold: { x: 20, y: 5 } });
  await waitUntil(() => off({ x: 20, y: 5 }, pose().volts) < 0.01, 2000, "pinned");
  patch("servo", servo, { hold: undefined });
  await waitUntil(() => off(target(), pose().angles!) < 5e-4, 2000, "on from the pin");

  // ---- the range is a stop, not a refusal ----
  patch("eye", eye, { target: { x: 2, y: 0 } });
  await waitUntil(() => results.at(-1)!.limited, 5000, "at the limit");
  assert.equal(results.at(-1)!.refused, undefined);
  patch("eye", eye, { target: { x: 0.02, y: 0.01 } });
  await waitUntil(() => off(target(), pose().angles!) < 5e-4, 4000, "back in range at once");

  // ---- gone: back to zero volts ----
  patch("eye", eye, { found: false });
  await waitUntil(() => off({ x: 0, y: 0 }, pose().volts) < 0.01, 4000, "home");
  assert.equal(results.at(-1)!.seen, false);

  // ---- a halt ends the link; a new run goes on from the mirror ----
  patch("eye", eye, { found: true });
  await waitUntil(() => off(target(), pose().angles!) < 5e-4, 4000, "again");
  motion.halt();
  await sleep(300);
  const rest = pose().volts;
  await sleep(200);
  assert(off(rest, pose().volts) < 1e-6, "a halted eye holds");
  unlink();
  patch("servo", servo, { run: 1 });
  unlink = motion.linkSetpoint("L", "out");
  await waitUntil(() => off(target(), pose().angles!) < 5e-4, 4000, "a new run");

  // ---- both eyes at the wide camera's marker, and home without it ----
  unlink();
  apply({ aim: { kind: "marker-aim", inputs: ["wide"], params: { cal, id: 7 } }, both: { kind: "mirror-out", inputs: ["aim"], params: {} } });
  const ends = (["L", "R"] as const).map((side) => motion.linkSetpoint(side, "both"));
  const seenAt = { x: Math.atan(20 / FOCAL), y: Math.atan(-20 / FOCAL) };
  for (const side of ["left", "right"] as const)
    await waitUntil(() => off(seenAt, pose(side).angles!) < 1e-4, 2000, `${side} at the wide marker`);
  patch("wide", wide, { found: false });
  for (const side of ["left", "right"] as const)
    await waitUntil(() => off({ x: 0, y: 0 }, pose(side).volts) < 0.01, 2000, `${side} home`);
  for (const end of [...ends, untap, ...unpose]) end();
  Graph.apply("test", {});
  console.log("OK: a marker steers the mirror natively, in reach, pinned, gone and halted");
} finally {
  Graph.apply("test", {});
  motion.close();
  device.close();
  await fake.stop();
}
process.exit(0);
