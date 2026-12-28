// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Each eye goes from 0 V to the farthest its lane says it reaches at full speed, on both axes and the corners, in both profiles.
import { open, ROOT, sleep } from "../lib.mjs";

const NEAR_V = 0.05, ARRIVE_MS = 120, MOST_V = 170;
const PLACES = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

/** Finds the app's motion stream, which no session shows, and keeps it for the rows. */
const FIND = `const { createRequire } = process.getBuiltinModule("node:module"), { Session } = process.getBuiltinModule("node:inspector");
  const inspector = new Session(); inspector.connect();
  const post = (method, params) => new Promise((done, failed) => inspector.post(method, params, (error, reply) => error ? failed(new Error(JSON.stringify(error))) : done(reply)));
  globalThis.edgeOf = createRequire("${ROOT}/app/package.json")("${ROOT}/core/dist/index.cjs").Motion.Motion.prototype;
  const { result } = await post("Runtime.evaluate", { expression: "globalThis.edgeOf" });
  const { objects } = await post("Runtime.queryObjects", { prototypeObjectId: result.objectId });
  await post("Runtime.callFunctionOn", { objectId: objects.objectId, functionDeclaration: "function () { globalThis.edgeOf = Array.from(this); }" });
  inspector.disconnect();
  globalThis.edgeOf = globalThis.edgeOf.find((motion) => { try { return motion.poseAt(process.hrtime.bigint()); } catch { return false; } });
  if (!globalThis.edgeOf) throw new Error("no motion stream");`;
const READ = `const { lanes, faults, clamps } = globalThis.edgeOf.probe(); return { faults, clamps, limits: lanes.map(({ limits }) => limits) };`;
/** Sends one eye to \`volt\` and says when its command, and its modelled mirror, came within NEAR_V for good. */
const go = (side, volt) => `const motion = globalThis.edgeOf, volt = ${JSON.stringify(volt)}, t0 = performance.now(), came = {};
  const off = (at) => Math.max(Math.abs(at.x - volt.x), Math.abs(at.y - volt.y));
  await api.session("manual-control").agentCommand("splitEye", { side: "${side}", volt });
  let last;
  while (performance.now() - t0 < 2500 && !(performance.now() - Math.max(came.command ?? Infinity, came.mirror ?? Infinity) > 80)) {
    const eye = motion.poseAt(process.hrtime.bigint())?.${side === "l" ? "left" : "right"};
    if (eye) for (const [what, at] of [["command", eye.volts], ["mirror", eye.mirror?.volts ?? eye.volts]]) {
      if (off(at) > ${NEAR_V}) came[what] = undefined; else came[what] ??= performance.now();
    }
    last = eye?.mirror?.volts;
    await new Promise((next) => setTimeout(next, 1));
  }
  return { commandMs: came.command && Math.round(came.command - t0), mirrorMs: came.mirror && Math.round(came.mirror - t0), last };`;

export default async function ({ row, skip }) {
  const app = await open("manual-control");
  await app.output(true);
  await sleep(500);
  await app.execute(FIND);
  const granted = (await app.telemetry("controller")).grant.profile;
  try {
    if ((await app.execute(READ)).limits[0].edgeVolts === undefined) return skip("each eye reaches its edge", "this head has no limits.edgeVolts (step6/planner-edge brings it)");
    const profiles = granted === "lifted" ? ["lifted", "baseline"] : ["baseline"];
    if (profiles.length === 1) skip("the lifted profile's edge", "the controller granted baseline only");
    for (const profile of profiles) {
      await app.execute(`globalThis.edgeOf.setProfile("${profile}")`); // the planner alone: baseline asks less of the drivers than what they were granted
      await sleep(700);
      const from = await app.execute(READ), { limits } = from;
      const fits = limits.every(({ edgeVolts, rangeVolts }) => edgeVolts > 0 && edgeVolts < rangeVolts && edgeVolts <= MOST_V);
      row(`${profile}: the edge is inside the range`, fits, limits);
      if (!fits) continue;
      for (const [i, side] of ["l", "r"].entries()) {
        const times = [], wrong = [], { edgeVolts } = limits[i];
        for (const [x, y] of PLACES) {
          await app.execute(go(side, { x: 0, y: 0 }));
          const volt = { x: x * edgeVolts, y: y * edgeVolts }, came = await app.execute(go(side, volt));
          await sleep(100);
          const { telemetry: { volt: shown, short, refused } } = await app.snapshot(), at = shown[side.toUpperCase()];
          times.push(came.commandMs ?? Infinity);
          if (!(came.commandMs < ARRIVE_MS) || Math.abs(at.x - volt.x) > NEAR_V || Math.abs(at.y - volt.y) > NEAR_V || refused[side.toUpperCase()]) wrong.push({ place: [x, y], ...came, at, short: short[side.toUpperCase()], refused: refused[side.toUpperCase()] });
        }
        await app.execute(go(side, { x: 0, y: 0 }));
        row(`${profile}, ${side.toUpperCase()}: 0 V to the edge on X, Y and the corners within ${ARRIVE_MS} ms`, !wrong.length, wrong.length ? wrong : `${edgeVolts.toFixed(3)} V, ${times.join(", ")} ms`);
      }
      const to = await app.execute(READ), motion = await app.motion();
      row(`${profile}: no fault, nothing clamped`, to.faults === from.faults && to.clamps === from.clamps, { faults: to.faults - from.faults, clamps: to.clamps - from.clamps, last: motion.lastPlannerFault });
    }
  } finally {
    await app.execute(`globalThis.edgeOf?.setProfile?.("${granted}"); delete globalThis.edgeOf;`).catch(() => {});
    await app.output(false);
  }
}
