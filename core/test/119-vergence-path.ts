// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Both eyes verge on a target without JavaScript: test-match (2x) and test-track ->
// vergence -> mirror-out (2x) -> the motion stream's tracks, on the fake controller.
// A hold keeps the pose, a write moves the eyes at once, a tracker comes and goes
// while the node runs, and ten misses leave the eyes on the last target.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import * as Graph from "core/Graph";
import { open } from "core/Motion";
import type { VergenceResult } from "core/Tracker";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("119-vergence-path: skipped (requires openpty)");
  process.exit(0);
}

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const motion = open(device);
const linear = (k: number) => ({ x: [0, 0, 0, 0, 0, 0, 0, k, 0, 0], y: [0, 0, 0, 0, 0, 0, 0, 0, k, 0] });
const model = { a2v: linear(340), v2a: linear(1 / 340) };
motion.setCalibration({ id: "vergence", eyeModels: [model, model], geometry: { baselineMm: 200 } });

type P = { x: number; y: number };
type Params = Record<string, unknown>;
const FOCAL = 2000, CENTER = { x: 1000, y: 600 };
const pxOf = (a: P) => ({ x: CENTER.x + FOCAL * Math.tan(a.x), y: CENTER.y + FOCAL * Math.tan(a.y) });
// A fovea shows up in the wide picture where its mirror points, less what the two
// cameras disagree by.
const PARTS = { L: { x: 0.02, y: 0.002 }, R: { x: -0.02, y: -0.002 } };
const match = (eye: "L" | "R"): Params => ({ hz: 60, latencyMs: 15, goal: CENTER, pxPerRad: -FOCAL, target: PARTS[eye] });
const track: Params = { hz: 60, latencyMs: 10, goal: CENTER, pxPerRad: FOCAL, target: { x: -0.005, y: 0.01 } };
const START = { x: 0.01, y: -0.01 };
const vergence: Params = {
  scale: 1, lens: { focal: { x: FOCAL, y: FOCAL }, center: CENTER }, baselineMm: 200,
  share: { pan: 0.5, verge: 0.5, v_shift: 0.5 }, limits: { pan: 0.08, verge: 1.1, v_shift: 0.03 },
  minScore: 0.5, hold: true, set: { n: 1, point: pxOf(START) },
};
const matches: Record<string, Params> = { L: match("L"), R: match("R") };
const apply = (tracked: boolean) => Graph.apply("test", { nodes: {
  L: { kind: "test-match", inputs: [], params: { ...matches.L } },
  R: { kind: "test-match", inputs: [], params: { ...matches.R } },
  ...(tracked && { track: { kind: "test-track", inputs: [], params: { ...track } } }),
  vergence: { kind: "vergence", inputs: tracked ? ["L", "R", "track"] : ["L", "R"], params: { ...vergence } },
  outL: { kind: "mirror-out", inputs: ["vergence"], params: { eye: "L" } },
  outR: { kind: "mirror-out", inputs: ["vergence"], params: { eye: "R" } },
} } as unknown as Graph.Description);
const patch = (id: string, held: Params, change: Params) => assert(Graph.patch("test", id, { ...Object.assign(held, change) }));
const set = (change: Params) => patch("vergence", vergence, change);
const row = () => Graph.report().find(({ id }) => id === "vergence")!;
const at = () => {
  const pose = motion.poseAt(steadyNowNs()), none = { x: NaN, y: NaN };
  return { L: pose?.left?.angles ?? none, R: pose?.right?.angles ?? none };
};
const off = (a: P, b: P) => Math.hypot(a.x - b.x, a.y - b.y);
const onto = (t: P, by = 1.5e-3) => (["L", "R"] as const).every((eye) => off(at()[eye], { x: t.x + PARTS[eye].x, y: t.y + PARTS[eye].y }) < by);
const block = (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;); };

try {
  apply(false);
  let last!: VergenceResult;
  const untap = Graph.tap<VergenceResult>("vergence", (r) => { last = r; });
  const ends = [motion.linkPose("L", "L"), motion.linkPose("R", "R"), motion.linkTrack(1, "outL"), motion.linkTrack(2, "outR")];
  // A write after the link: a track the lanes can follow.
  set({ set: { n: 2, point: pxOf(START), dof: { panX: 0, panY: 0, verge: 0, v_shift: 0 } } });
  await sleep(50);
  motion.follow("L", { track: 1 });
  motion.follow("R", { track: 2 });

  // ---- held: both eyes on the raw ray, parallel, and the error is told ----
  await waitUntil(() => off(at().L, START) < 1e-4 && off(at().R, START) < 1e-4, 2000, "on the ray");
  await waitUntil(() => last?.verdict === "held" && last.pairs > 3, 2000, "held pairs");
  await waitUntil(() => (last.error?.verge ?? 0) > 0.03, 2000, "the eyes should turn towards each other");
  assert.deepEqual(last.dof, { panX: 0, panY: 0, verge: 0, v_shift: 0 });

  // ---- the law, with JavaScript blocked ----
  set({ hold: false });
  for (let i = 0; i < 3; i++) block(1000), await sleep(5); // a host silent for longer halts the mirrors
  const seen = at();
  assert(onto(START), `verged: ${JSON.stringify(seen)}`);
  await sleep(50);
  assert.equal(last.verdict, "stepped");
  assert(last.dof.verge > 0.1 && Math.abs(last.dof.v_shift - 0.002) < 5e-4);
  assert.deepEqual(row().inputs.slice(0, 2).map(({ transport }) => transport), ["native", "native"]);

  // ---- a mirror that goes elsewhere: the loop asks on, integrates nothing, and picks up there ----
  const pairsOn = async (n: number) => { const from = last.pairs; await waitUntil(() => last.pairs >= from + n, 5000, `${n} pairs`); };
  const taken = last.dof;
  motion.follow("L", { angles: START });
  for (const [eye, x] of [["L", 0.05], ["R", -0.05]] as const) patch(eye, matches[eye]!, { target: { x, y: 0 } });
  await pairsOn(40);
  assert.equal(last.verdict, "not following");
  assert(Math.abs(last.dof.verge - taken.verge) < 0.02, `wound up: ${JSON.stringify([taken, last.dof])}`);
  for (const eye of ["L", "R"] as const) patch(eye, matches[eye]!, { target: PARTS[eye] });
  motion.follow("L", { track: 1 });
  await waitUntil(() => last.verdict === "stepped", 1000, "following again");
  await waitUntil(() => onto(START), 4000, "verged after it");

  // ---- a target that repeats: the best place takes turns, the eyes stay and lock ----
  await waitUntil(() => last.settled, 6000, "settled");
  const stood = last.dof;
  for (const eye of ["L", "R"] as const) patch(eye, matches[eye]!, { period: 30 });
  await pairsOn(40);
  assert(last.settled && last.repeating && last.verdict === "stepped" && Math.abs(last.dof.verge - stood.verge) < 0.01, JSON.stringify([stood, last]));
  // Half a period further at once, for each eye: either side is as near.
  patch("L", matches.L!, { target: { x: PARTS.L.x + 15 / FOCAL, y: PARTS.L.y } });
  patch("R", matches.R!, { target: { x: PARTS.R.x - 15 / FOCAL, y: PARTS.R.y } });
  await waitUntil(() => last.verdict === "ambiguous", 1000, "ambiguous");
  const between = last.dof;
  await pairsOn(30);
  assert(last.verdict === "ambiguous" && !last.settled && last.dof.verge === between.verge, JSON.stringify([between, last]));
  for (const eye of ["L", "R"] as const) patch(eye, matches[eye]!, { period: 0, target: PARTS[eye] });
  await waitUntil(() => last.verdict === "stepped" && !last.repeating, 1000, "one place again");
  await waitUntil(() => onto(START), 4000, "verged after it");

  // ---- a place that only one eye has: no depth puts both there, and nothing is stepped on ----
  patch("L", matches.L!, { target: { x: PARTS.L.x + 0.02, y: PARTS.L.y } });
  await waitUntil(() => last.verdict === "low score", 1000, "no partner");
  assert.deepEqual([last.eyes.L.named, last.eyes.L.counted, last.eyes.L.place, last.clear], [1, 0, null, false]);
  assert.match(row().error ?? "", /no partner in the other eye/);
  const alone = last.dof;
  await sleep(200);
  assert.deepEqual(last.dof, alone);
  patch("L", matches.L!, { target: PARTS.L });
  await waitUntil(() => last.verdict === "stepped" && onto(START), 4000, "both have it again");

  // ---- a match nobody can trust ----
  patch("L", matches.L!, { found: false });
  await waitUntil(() => last.verdict === "low score", 1000, "low score");
  const pose = last.dof;
  await sleep(200);
  assert.deepEqual(last.dof, pose);

  // ---- a write of one quantity leaves the others where the law has them ----
  set({ hold: true, set: { n: 20, dof: { verge: pose.verge / 2 } } });
  await waitUntil(() => last.set === 20, 1000, "the write");
  assert.deepEqual(last.dof, { ...pose, verge: pose.verge / 2 });
  set({ hold: false, set: { n: 21, dof: { verge: pose.verge } } });
  patch("L", matches.L!, { found: true });
  await waitUntil(() => onto(START), 4000, "verged after the write");

  // ---- a tracker comes while the node runs ----
  const { epoch } = row();
  apply(true);
  assert.equal(row().epoch, epoch, "the node goes on");
  assert.deepEqual(row().inputs.slice(0, 3).map(({ from }) => from), ["L", "R", "track"]);
  await waitUntil(() => last.track.results > 3, 1000, "tracker results");
  assert.equal(last.track.tracking, false, "nobody asked to follow");
  assert(Math.abs(last.dof.verge - pose.verge) < 0.05, "and keeps its pose");
  set({ follow: 1 });
  block(1000);
  await sleep(5);
  block(1000);
  assert(onto(track.target as P), `tracked: ${JSON.stringify(at())}`);
  await sleep(30);
  assert(last.track.tracking && last.track.bbox && !last.track.lost);
  assert(off(last.target, pxOf(track.target as P)) < 2);

  // ---- lost: the eyes stay, a new run finds it again ----
  patch("track", track, { found: false });
  await waitUntil(() => last.track.lost, 1000, "lost");
  assert(onto(track.target as P, 3e-3));
  patch("track", track, { found: true });
  await sleep(200);
  assert.equal(last.track.tracking, false, "a lost object is not taken up again unasked");
  set({ follow: 2 });
  await waitUntil(() => last.track.tracking, 1000, "a new run");

  // ---- a drag: the raw ray, parallel, at once ----
  const drag = { x: -0.01, y: 0.02 };
  set({ hold: true, follow: 0, set: { n: 3, point: pxOf(drag), dof: { panX: 0, panY: 0, verge: 0, v_shift: 0 } } });
  await waitUntil(() => off(at().L, drag) < 1e-4 && off(at().R, drag) < 1e-4, 1000, "the cursor's ray");

  // ---- an eye's own trim ----
  const turn = { x: 0.004, y: -0.003 };
  set({ turn: { L: turn, R: { x: 0, y: 0 } } });
  await waitUntil(() => off(at().L, { x: drag.x + turn.x, y: drag.y + turn.y }) < 1e-4 && off(at().R, drag) < 1e-4, 1000, "the trim");
  set({ turn: undefined });
  await waitUntil(() => off(at().L, drag) < 1e-4, 1000, "no trim");

  // ---- it goes while the node runs ----
  apply(false);
  assert.equal(row().epoch, epoch);
  // A trim in the same command as a new run is sent at once, not with the next pair.
  for (const eye of ["L", "R"] as const) patch(eye, matches[eye]!, { hz: 0.5 });
  await sleep(100);
  set({ turn: { L: turn, R: { x: 0, y: 0 } }, follow: 3 });
  await waitUntil(() => off(at().L, { x: drag.x + turn.x, y: drag.y + turn.y }) < 1e-4, 200, "the trim beside a new run");
  set({ turn: undefined, follow: 0 });
  await waitUntil(() => off(at().L, drag) < 1e-4, 200, "no trim beside the end of a run");
  for (const eye of ["L", "R"] as const) patch(eye, matches[eye]!, { hz: 60 });
  set({ hold: false });
  await waitUntil(() => onto(drag), 4000, "verged again");

  // ---- a halt holds the eyes; the node's tracks move nobody ----
  motion.halt();
  await sleep(300);
  const rest = at();
  set({ set: { n: 6, point: pxOf(START) } });
  await sleep(300);
  assert(off(rest.L, at().L) < 1e-6 && off(rest.R, at().R) < 1e-6);

  // ---- the controller goes: nothing is integrated, and the next one starts where this one was ----
  motion.follow("L", { track: 1 });
  motion.follow("R", { track: 2 });
  set({ turn: undefined, set: { n: 7, point: pxOf(START) } });
  await waitUntil(() => last.verdict === "stepped" && onto(START), 4000, "verged before the cut");
  const cut = last.dof;
  device.close();
  for (const [eye, x] of [["L", 0.05], ["R", -0.05]] as const) patch(eye, matches[eye]!, { target: { x, y: 0 } });
  await pairsOn(40);
  assert.equal(last.verdict, "not following");
  assert(Math.abs(last.dof.verge - cut.verge) < 0.02 && Math.abs(last.dof.panX - cut.panX) < 2e-3, `wound up: ${JSON.stringify([cut, last.dof])}`);

  // ---- a dead input is named, though nothing arrives to say so ----
  const out = () => Graph.report().find(({ id }) => id === "outL")!;
  assert.equal(out().state, "running");
  patch("L", matches.L!, { hz: 0.4 });
  await waitUntil(() => out().state === "starved" && /^starved: no aim for \d+ ms/.test(out().error!), 2000, "starved");
  for (const end of [...ends, untap]) end();
  Graph.apply("test", {});
  console.log("OK: both eyes verge natively, held, stepped, tracked, lost, dragged and halted");
} finally {
  Graph.apply("test", {});
  motion.close();
  device.close();
  await fake.stop();
}
process.exit(0);
