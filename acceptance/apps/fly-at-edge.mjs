// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A still target past an eye's range is flown at the edge, and each app says how far short that is. Stores nothing.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { liveObjects, open, page, sleep } from "../lib.mjs";

const NEAR_V = 0.05, NEAR_DEG = 0.07, SETTLE_MS = 500, MOST_V = 170, EYES = ["L", "R"], AXES = ["x", "y"], ORIGIN = { x: 0, y: 0 };
const DEG = 180 / Math.PI, WIDE_EDGE = { x: 30, y: 575 }, WIDE_CENTRE = { x: 840, y: 575 };

/** The live objects of the app that have `own` as a field of theirs. */
const withField = (own) => liveObjects("Motion.Motion").replace(/globalThis\.sought = createRequire[^\n]*/, "globalThis.sought = Object.prototype;")
  .replace("Array.from(this)", `Array.from(this).filter((o) => { try { return Object.hasOwn(o, \\'${own}\\'); } catch { return false; } })`);
/** Keeps the app's motion stream, lease and controller for the rows. */
const KEEP = `{ ${liveObjects("Motion.Motion")}
    globalThis.stream = found.find((motion) => { try { return motion.poseAt(process.hrtime.bigint()); } catch { return false; } }) ?? found[0]; }
  { ${withField("shortfallListeners")} globalThis.lease = found.find((lease) => !lease.released); }
  { ${withField("exposureListeners")} globalThis.node = found.find((o) => o.bound); globalThis.device = globalThis.node?.bound; }
  if (!globalThis.stream || !globalThis.lease || !globalThis.device) throw new Error("no stream, lease or controller");
  globalThis.told = []; globalThis.lease.onFault(({ kind, lane, detail, value }) => globalThis.told.push({ kind, lane, detail, value, at: globalThis.stream.poseAt(process.hrtime.bigint()).left.volts }));`;
const READ = `const { faults, clamps, lanes } = globalThis.stream.probe(), { left, right } = globalThis.stream.poseAt(process.hrtime.bigint());
  const { L, R } = globalThis.lease.shortfall, of = (eye, short, { limits }) => ({ flown: eye.volts, angles: eye.angles, short, edge: limits.edgeVolts, range: limits.rangeVolts });
  return { faults, clamps, L: of(left, L, lanes[0]), R: of(right, R, lanes[1]) };`;
/** Tells the app a grant as its controller would, and films the commanded volts; the drivers keep their own profile. */
const GRANT = (profile) => `const t0 = performance.now(), film = [];
  for (const told of globalThis.device.grantListeners) told({ profile: "${profile}", grant: "granted" });
  while (performance.now() - t0 < 700) { const { left, right } = globalThis.stream.poseAt(process.hrtime.bigint()); film.push([left.volts.x, left.volts.y, right.volts.x, right.volts.y]); await new Promise((next) => setTimeout(next, 2)); }
  return film;`;
/** The planner's own range cut to volts, or its calibration as it was; the app sends nothing. */
const RANGE = (volts) => `const { node, stream } = globalThis, { left } = stream.poseAt(process.hrtime.bigint()), { calibration } = node;
  stream.setCalibration(${volts} ? { ...calibration, limits: { ...calibration.limits, rangeD: Math.abs(left.d.x / left.volts.x) * ${volts} } } : calibration);
  node.judge();
  const t0 = performance.now(), film = [];
  while (performance.now() - t0 < 700) { const { left, right } = stream.poseAt(process.hrtime.bigint()); film.push([left.volts.x, left.volts.y, right.volts.x, right.volts.y]); await new Promise((next) => setTimeout(next, 2)); }
  return film;`;
/** A pad's badge: degrees short of an asked angle, volts short of asked volts. */
const badges = (id) => page(id, `return await w.webContents.executeJavaScript('[...document.querySelectorAll(".pad-frame")].map((pad) => pad.querySelector(".short")?.textContent.trim() ?? null)', true)`);
/** An eye asked for volts says the volts left, as its badge does. */
const saysVolts = (told, { short: { x, y } }, badge) => Math.abs(told?.volts - Math.hypot(x, y)) < NEAR_V && badge === `short${told.volts.toFixed(told.volts < 1 ? 2 : 1)} V`;
const shown = ({ x, y }) => `${x.toFixed(2)}, ${y.toFixed(2)}`;

/** What is wrong with an eye's place: it is flown at `asked` cut at the edge on each axis, and its shortfall is the rest. */
function misplaced({ flown, short, edge }, volt) {
  return AXES.filter((axis) => {
    const asked = flown[axis] + short[axis], cut = Math.max(-edge, Math.min(edge, asked));
    return Math.abs(flown[axis] - cut) > NEAR_V || Math.abs(volt[axis] - cut) > NEAR_V || Math.abs(flown[axis]) > MOST_V;
  });
}

async function manualControl({ row, eye }) {
  const app = await open("manual-control");
  await app.output(true);
  const steer = async (x, y, distance_mm = 1e9) => { await app.command("steer", { mode: "angle", value: { x, y }, distance_mm, shift_deg: 0 }); await sleep(SETTLE_MS); };
  await steer(0, 0);
  await app.execute(KEEP);
  const read = async () => { const [at, { telemetry }] = [await app.execute(READ), await app.snapshot()]; return { at, volt: telemetry.volt, short: telemetry.short, refused: telemetry.refused }; };
  const from = (await read()).at, granted = (await app.telemetry("controller")).grant.profile;
  await steer(0.05, 0.05);
  const near = (await read()).at, reach = Object.fromEntries(AXES.map((axis) => [axis, 0.05 * near.L.edge / Math.min(...EYES.map((e) => near[e].flown[axis] - from[e].flown[axis]))]));
  await steer(0, 0);
  await eye("manual-control", "manual-control-inside");

  const seen = [];
  const place = async (name, x, y, distance, wanted) => {
    await steer(x, y, distance);
    const now = await read(), wrong = [];
    for (const e of EYES) {
      const past = now.at[e].short.x !== 0 || now.at[e].short.y !== 0, degrees = distance ? null : Math.hypot(x - now.at[e].angles.x, y - now.at[e].angles.y) * DEG;
      const bad = [...misplaced(now.at[e], now.volt[e]), past !== wanted[e] && "past", past !== (now.short[e] !== null) && "shown", past && degrees !== null && Math.abs(degrees - now.short[e]) > NEAR_DEG && `degrees ${degrees}`, now.refused[e] && "refused"].filter(Boolean);
      if (bad.length) wrong.push({ eye: e, bad, ...now.at[e], volt: now.volt[e], shortDeg: now.short[e] });
      seen.push(`${name} ${e} ${shown(now.at[e].flown)} short ${shown(now.at[e].short)} V ${now.short[e]?.toFixed(2) ?? "-"} deg`);
    }
    return wrong.map((w) => ({ place: name, ...w }));
  };
  const both = { L: true, R: true }, none = { L: false, R: false }, k = 1.15, wrong = [];
  for (const [name, x, y] of [["+X", k, 0], ["-X", -k, 0], ["+Y", 0, k], ["-Y", 0, -k], ["+X+Y", k, k], ["+X-Y", k, -k], ["-X+Y", -k, k], ["-X-Y", -k, -k]]) {
    wrong.push(...await place(name, x * reach.x, y * reach.y, undefined, both));
    if (name === "+X+Y") await eye("manual-control", "manual-control-short");
  }
  row("Manual Control, linked: past the range on X, Y and the corners, flown at the edge and said", !wrong.length, wrong.length ? wrong : seen.splice(0).join("; "));
  seen.length = 0;
  // Converging on a near point turns the eyes apart: one passes its edge alone.
  const single = [];
  await steer(0.9 * reach.x, 0, 700);
  const first = (await read()).at, passed = EYES.find((e) => first[e].short.x !== 0) ?? "none", other = passed === "L" ? "R" : "L";
  single.push(...await place("+X near", 0.9 * reach.x, 0, 700, { ...none, [passed]: true }), ...await place("-X near", -0.9 * reach.x, 0, 700, { ...none, [other]: true }));
  row("Manual Control: one eye past its range, the other goes on", passed !== "none" && !single.length, single.length ? single : seen.splice(0).join("; "));
  // Just past the edge of the eye that reaches it first.
  await steer(k * reach.x, 0);
  const atEdge = (await read()).at, least = EYES.reduce((a, b) => (atEdge[a].angles.x < atEdge[b].angles.x ? a : b)), small = [];
  for (const past of [0.03, 0.07, 0.2]) { const ask = atEdge[least].angles.x + past / DEG; await steer(ask, atEdge[least].angles.y); const now = await read(); small.push({ eye: least, past, short: now.short[least], volts: +now.at[least].short.x.toFixed(2), flownDeg: +(Math.hypot(ask - now.at[least].angles.x, atEdge[least].angles.y - now.at[least].angles.y) * DEG).toFixed(4) }); }
  row("a small shortfall reads right", small.every(({ short, flownDeg }) => Math.abs(short - flownDeg) < 0.01), small);
  await steer(0.02, 0.01);
  const back = await read();
  row("back inside, the shortfall is gone", EYES.every((e) => back.short[e] === null && !misplaced(back.at[e], back.volt[e]).length && back.at[e].short.x === 0), back.short);

  await steer(k * reach.x, 0.3 * reach.y);
  const span = (film, i) => Math.max(...film.map((v) => v[i])) - Math.min(...film.map((v) => v[i])), asked = (r, e) => r.at[e].flown.x + r.at[e].short.x;
  let based;
  for (const [what, there, back, least] of [["another profile", GRANT("baseline"), GRANT("lifted"), 0], ["a tighter range", RANGE(150), RANGE(0), 10]]) {
    const before = await read(), down = await app.execute(there), now = await read(), up = await app.execute(back), after = await read(), all = [before, now, after];
    based ??= now;
    const kept = EYES.every((e, i) => {
      const step = before.at[e].edge - now.at[e].edge;
      return step >= least && all.every((r) => !misplaced(r.at[e], r.volt[e]).length && Math.abs(asked(r, e) - asked(before, e)) < NEAR_V) && [down, up].every((film) => span(film, 2 * i) < step + NEAR_V && span(film, 2 * i + 1) < NEAR_V)
        && (step < NEAR_V || now.short[e] > before.short[e] + NEAR_DEG) && Math.abs(after.short[e] - before.short[e]) < 0.001;
    });
    row(`${what} with the target kept: the eyes move by the edges' difference, the shortfall follows by itself`, granted === "lifted" && kept,
      { granted, ...Object.fromEntries(EYES.map((e, i) => [e, { edges: all.map((r) => +r.at[e].edge.toFixed(3)), flown: all.map((r) => shown(r.at[e].flown)), deg: all.map((r) => +(r.short[e] ?? 0).toFixed(3)), movedV: [down, up].map((film) => [+span(film, 2 * i).toFixed(3), +span(film, 2 * i + 1).toFixed(3)]) }])) });
  }

  for (const side of ["l", "r"]) await app.command("splitEye", { side, volt: { x: 160, y: 10 } });
  await sleep(SETTLE_MS);
  await app.execute(RANGE(130));
  await sleep(200);
  const pinned = await read(), told = await badges("manual-control");
  await eye("manual-control", "manual-control-pinned");
  await app.execute(RANGE(0));
  await sleep(200);
  row("pinned eyes past a tighter range say volts", EYES.every((e, i) => saysVolts(pinned.short[e], pinned.at[e], told[i]) && !misplaced(pinned.at[e], pinned.volt[e]).length), Object.fromEntries(EYES.map((e, i) => [e, { flown: shown(pinned.at[e].flown), short: shown(pinned.at[e].short), says: pinned.short[e], badge: told[i] }])));

  await steer(k * reach.x, 0.3 * reach.y);
  await app.output(false);
  await sleep(SETTLE_MS);
  const off = (await app.telemetry()).short;
  await app.execute(`const { device } = globalThis, { enable } = Object.getPrototypeOf(device); device.enable = () => enable.call(device, "baseline");`);
  await app.output(true);
  await sleep(1500);
  const idle = (await app.telemetry()).short;
  await steer(k * reach.x, 0.3 * reach.y);
  await sleep(SETTLE_MS);
  const on = await read(), { grant } = await app.telemetry("controller");
  row("output off ends the shortfall, on does not bring it back, a command does, at the baseline edge", EYES.every((e) => off[e] === null && idle[e] === null && on.short[e] !== null && !misplaced(on.at[e], on.volt[e]).length && Math.abs(on.at[e].edge - based.at[e].edge) < NEAR_V) && grant.profile === "baseline", { off, idle, on: on.short, grant: grant.profile, at: EYES.map((e) => ({ ...on.at[e], volt: on.volt[e] })) });
  const to = on.at;
  row("Manual Control: no fault, nothing clamped", to.faults === from.faults && to.clamps === from.clamps, { faults: to.faults - from.faults, clamps: to.clamps - from.clamps, edges: { granted: from.L.edge, range: from.L.range } });
  await app.output(false);
}

async function mirrorLink({ row, eye, profile }) {
  const app = await open("mirror-link");
  await app.output(true);
  await app.command("steer", WIDE_CENTRE);
  await sleep(SETTLE_MS);
  await eye("mirror-link", "mirror-link-inside");
  await app.execute(KEEP);
  const from = await app.execute(READ);
  /** The pose that a capture's metadata states. */
  const stated = async (name) => {
    const path = join(profile, name);
    await app.command("captureShot", {});
    await app.command("saveCapture", { path, format: "png" });
    const text = readdirSync(path, { recursive: true }).filter((file) => file.endsWith(".json")).map((file) => readFileSync(join(path, file), "utf8")).find((json) => json.includes("center_pose"));
    return text ? find(JSON.parse(text), "center_pose") : null;
  };
  const inner = await stated("inner-shot");
  for (const side of EYES) await app.command("steerEye", { side, pos: { x: from[side].edge * 1.12, y: from[side].edge * 0.4 } });
  await sleep(SETTLE_MS);
  await eye("mirror-link", "mirror-link-short");
  const at = await app.execute(READ), { short, volt } = await app.telemetry();
  row("MirrorLink idle past the range: at the edge, and said", EYES.every((e) => at[e].short.x > 1 && short[e] !== null && !misplaced(at[e], volt[e]).length), Object.fromEntries(EYES.map((e) => [e, { flown: shown(at[e].flown), short: shown(at[e].short), deg: short[e] }])));
  const pose = await stated("edge-shot");
  row("a capture there states the pose flown", !!pose && EYES.every((e) => AXES.every((axis) => Math.abs(pose.volt[e][axis] - at[e].flown[axis]) < NEAR_V)), pose ? { stated: EYES.map((e) => shown(pose.volt[e])), flown: EYES.map((e) => shown(at[e].flown)), angleDeg: EYES.map((e) => +(Math.hypot(pose.angle[e].x - at[e].angles.x, pose.angle[e].y - at[e].angles.y) * DEG).toFixed(4)), inside: EYES.map((e) => `${shown(inner.volt[e])} for ${shown(from[e].flown)}`) } : "no center_pose in the capture's metadata");
  const refusal = async () => { const started = await app.command("startScan").catch(({ status }) => status === 422 ? false : status), { scan_blocked, scan_refused, perf } = await app.telemetry(); if (started) await app.command("stopScan"); return { started, running: perf.motion.running, blocked: scan_blocked, refused: scan_refused }; };
  const past = await refusal();
  for (const side of EYES) await app.command("steerEye", { side, pos: { x: from[side].edge * 0.98, y: 0 } });
  await sleep(SETTLE_MS);
  const leaves = await refusal();
  row("a scan centred past the range, or whose path leaves it, is refused", [past, leaves].every(({ started, blocked }) => started === false && blocked) && !past.running && !leaves.running, { past, leaves });
  await app.command("steer", WIDE_CENTRE);
  await sleep(SETTLE_MS);
  const inside = await app.telemetry(), to = await app.execute(READ);
  row("MirrorLink back inside: gone, no fault", EYES.every((e) => inside.short[e] === null) && to.clamps === from.clamps, { short: inside.short, faults: to.faults - from.faults, clamps: to.clamps - from.clamps });
}
const find = (value, key) => value && typeof value === "object" ? value[key] ?? Object.values(value).map((inner) => find(inner, key)).find(Boolean) : undefined;

async function splitTracking({ row, eye }) {
  const app = await open("split-tracking");
  await app.output(true);
  await app.patch({ tracker_type: "kcf" });
  const both = async (volt) => { for (const e of EYES) await app.command("steerEye", { eye: e, volt }); await sleep(SETTLE_MS); };
  await both(ORIGIN);
  await app.execute(KEEP);
  await eye("split-tracking", "split-tracking-inside");
  const from = await app.execute(READ), { edge } = from.L;
  await both({ x: edge + 20, y: 12 });
  await eye("split-tracking", "split-tracking-short");
  const at = await app.execute(READ), { short, volt } = await app.telemetry();
  const said = await badges("split-tracking");
  row("Split Tracking past the range: at the edge, 20 V short, and said", EYES.every((e, i) => Math.abs(at[e].short.x - (edge + 20 - at[e].edge)) < NEAR_V && saysVolts(short[e], at[e], said[i]) && !misplaced(at[e], volt[e]).length), Object.fromEntries(EYES.map((e, i) => [e, { flown: shown(at[e].flown), short: shown(at[e].short), says: short[e], badge: said[i] }])));
  const pads = () => page("split-tracking", `return await w.webContents.executeJavaScript('[...document.querySelectorAll(".pad-frame")].map((pad) => [pad.classList.contains("ui-refused"), pad.querySelector(".short")?.textContent ?? null])', true)`);
  const watch = async () => {
    const seen = [];
    for (let k = 0; k < 10; k++) { await sleep(150); const { refused, short, tracking } = await app.telemetry(), shown = await pads(); EYES.forEach((e, i) => seen.push({ eye: e, refused: refused[e] !== null, short: short[e], tracking: tracking[e], pad: shown[i] })); }
    return seen;
  };
  const range = from.L.range, runs = [];
  for (const volt of [{ x: edge + 20, y: 12 }, { x: 12, y: edge + 20 }, { x: -edge - 20, y: 12 }, { x: edge + 20, y: 12 }]) {
    await both(volt);
    const stood = await app.execute(READ);
    // From the arm itself: the servo's own first step comes with a later picture.
    const film = await app.execute(`const film = [], split = api.session("split-tracking"), t0 = performance.now();
      for (const eye of ["L", "R"]) void split.agentCommand("armCenter", { eye });
      while (performance.now() - t0 < 600) { const { left, right } = globalThis.stream.poseAt(process.hrtime.bigint()); film.push([performance.now() - t0, left.volts.x, left.volts.y, right.volts.x, right.volts.y]); await new Promise((next) => setTimeout(next, 1)); }
      return film;`);
    const off = (v) => Math.max(...EYES.map((e, i) => Math.hypot(v[1 + 2 * i] - stood[e].flown.x, v[2 + 2 * i] - stood[e].flown.y)));
    const seen = await watch();
    runs.push({ volt, first5msV: +Math.max(...film.filter(([ms]) => ms < 5).map(off)).toFixed(3), in600msV: +Math.max(...film.map(off)).toFixed(3), inRange: film.every((v) => v.slice(1).every((x) => Math.abs(x) <= range)), refused: seen.filter((one) => one.refused).length, told: seen.filter((one) => one.short !== null).length, both: seen.filter(({ pad }) => pad[0] && pad[1] !== null).length, short: seen.filter(({ pad }) => pad[1] !== null).length });
  }
  row("arming there starts at the edge", runs.every((run) => run.first5msV < NEAR_V && run.inRange), runs.map(({ volt, first5msV, in600msV }) => ({ volt: shown(volt), first5msV, in600msV })));
  row("armed at the edge, no pad shows a shortfall", runs.every(({ short }) => short === 0), runs.map(({ refused, told, short }) => ({ refused, told, padShort: short, of: 20 })));
  const unforced = await app.execute(READ);
  // The trackers hold 150 V, and the range shrinks to 130 V: both servos now ask past it.
  await both({ x: 150, y: 12 });
  for (const e of EYES) await app.command("armCenter", { eye: e });
  await sleep(1000);
  await app.execute(RANGE(130));
  const outside = await watch(), outsideAt = await app.volts();
  await app.execute(RANGE(0));
  row("a tracker that asks past the range: its pad says refused and no shortfall", outside.some(({ pad }) => pad[0]) && outside.every(({ refused, pad }) => pad[1] === null && pad[0] === refused), { refused: outside.filter(({ pad }) => pad[0]).length, short: outside.filter(({ pad }) => pad[1] !== null).length, told: outside.filter((one) => one.short !== null).length, tracking: outside.filter((one) => one.tracking).length, of: 20, volts: outsideAt.map((v) => +v.toFixed(2)) });
  const to = await app.execute(READ), told = await app.execute("return JSON.parse(JSON.stringify(globalThis.told, (key, value) => typeof value === 'bigint' ? String(value) : value));");
  // At the cut the planner may refuse a servo's aim once itself: `plan`, Range.
  row("Split Tracking: no fault but a refused aim at the cut, nothing clamped", unforced.faults === from.faults && told.every(({ kind, detail }) => kind === "plan" && detail === "Range") && to.clamps === from.clamps, { beforeTheCut: unforced.faults - from.faults, faults: to.faults - from.faults, told, clamps: to.clamps - from.clamps });
}

async function extrinsic({ row, eye }) {
  const app = await open("calibrate-extrinsic");
  await app.output(true);
  await app.command("finalize");
  if (await app.until("telemetry.finalized", Boolean) === null) return row("Extrinsic: the kept samples give a fit", false, (await app.telemetry()).fin);
  await app.command("setStep", { step: "PRV" });
  await app.execute(KEEP);
  await app.command("setPreviewTarget", { p: WIDE_CENTRE });
  await sleep(SETTLE_MS + 300);
  await eye("calibrate-extrinsic", "extrinsic-inside");
  const inside = (await app.telemetry()).short;
  await app.command("setPreviewTarget", { p: WIDE_EDGE });
  await sleep(SETTLE_MS + 300);
  await eye("calibrate-extrinsic", "extrinsic-short");
  const at = await app.execute(READ), { short, preview } = await app.telemetry();
  const told = await badges("calibrate-extrinsic");
  row("Extrinsic Preview past the range: at the edge, and said", EYES.every((e, i) => inside[e] === null && saysVolts(short[e], at[e], told[i]) && !misplaced(at[e], preview.pos[e]).length), Object.fromEntries(EYES.map((e, i) => [e, { flown: shown(at[e].flown), short: shown(at[e].short), says: short[e], badge: told[i] }])));
  const left = {};
  for (const step of ["FIN", "CAL"]) {
    await app.command("setStep", { step });
    await sleep(300);
    left[step] = (await app.telemetry()).short;
    await app.command("setStep", { step: "PRV" });
    await app.command("setPreviewTarget", { p: WIDE_EDGE });
    await sleep(SETTLE_MS);
    left[`${step} back`] = (await app.telemetry()).short;
  }
  row("leaving Preview ends it, coming back shows it", ["FIN", "CAL"].every((step) => EYES.every((e) => left[step][e] === null && left[`${step} back`][e] !== null)), left);
}

async function drift({ row }) {
  const app = await open("calibrate-drift");
  await app.output(true);
  await app.command("follow");
  await sleep(SETTLE_MS);
  await app.execute(KEEP);
  // The run keeps its looks inside the range by itself: one that thinks the range wide asks past it.
  await app.execute(`const { lease } = globalThis, { limits } = lease;
    lease.limits = function () { const { L, R } = limits.call(this); return { L: { ...L, rangeVolts: 1e6 }, R: { ...R, rangeVolts: 1e6 } }; };`);
  const from = performance.now(), looked = [];
  let done = false;
  const run = app.command("selfCalibrate", { cols: 2, rows: 2, rangeX: 0.3, rangeY: 0.25 }).then((value) => value, ({ message }) => message.slice(0, 200)).finally(() => { done = true; });
  while (!done) { const points = (await app.telemetry()).selfCalibration.grid?.points ?? []; for (const { fault } of points.slice(looked.length)) if (fault) looked.push({ ms: Math.round(performance.now() - from), code: fault.code }); else break; await sleep(20); }
  const result = await run, points = (await app.telemetry()).selfCalibration.grid?.points ?? [], took = Math.round(performance.now() - from);
  row("Drift: a move past the range fails at once with refused", points.length === 4 && points.every(({ fault }) => fault?.code === "refused") && took < 3000, { tookMs: took, looked, codes: points.map(({ state, fault }) => fault?.code ?? state), result });
  await app.output(false);
}

export default async function (tools) {
  for (const [what, work] of Object.entries({ manualControl, mirrorLink, splitTracking, extrinsic, drift }))
    try { await work(tools); } catch (error) { tools.row(`${what} ran to its end`, false, String(error.message ?? error).slice(0, 400)); }
}
