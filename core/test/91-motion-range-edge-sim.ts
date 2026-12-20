// Tour replacements on the simulated rig of run 12 (lifted, 120 V range,
// rig emitters): the transition storm that stuck a lane outside the range,
// a fuzz of replacements at the range edge, and the return of a lane left
// outside its range.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MirrorRecord, type MotionFault, type Visit, open } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./support/motion-controller-records.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
const D = 163.8375;
const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = (hz: number, q: number) => ({ resonanceHz: bounds(hz, 0.02), q: bounds(q, 0.25), gainRadPerVolt: bounds(1 / 1100, 0.1), delayUs: { value: 25, min: 0, max: 200 }, tiltLimitRad: 0.2 });
const recordOf = (x: [number, number], y: [number, number]): MirrorRecord => ({ x: axis(...x), y: axis(...y), filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 }, voltageLimit: 170, slewVoltsPerMs: 8 });
const records: [MirrorRecord, MirrorRecord] = [recordOf([319.64, 29.65], [317.71, 27.85]), recordOf([328.67, 28.69], [327.34, 27.79])];
const EM: Record<string, { L: { x: number; y: number }; R: { x: number; y: number } }> = {
  e03: { L: { x: -26.661, y: 15.525 }, R: { x: -58.464, y: 14.442 } },
  e21: { L: { x: 0.435, y: 15.292 }, R: { x: -31.259, y: 14.721 } },
  e39: { L: { x: 27.624, y: 15.071 }, R: { x: -3.592, y: 14.975 } },
  e57: { L: { x: 54.488, y: 14.832 }, R: { x: 24.279, y: 15.212 } },
  e75: { L: { x: 82.35, y: 14.612 }, R: { x: 51.782, y: 15.435 } },
};
const KEYS = Object.keys(EM);
const PXV = { R: { x: 30.3, y: 27.1 }, L: { x: 31.5, y: 27.8 } };
const T = Number(process.env.T ?? 12300), RPX = Number(process.env.RPX ?? 330), LPX = 1100;
const PROFILE = (process.env.PROFILE ?? "lifted") as "lifted" | "baseline";
const ringShape = (eye: "L" | "R") => ({ kind: "ring", periodUs: T, ampRad: RPX / PXV[eye].y, ratio: PXV[eye].y / PXV[eye].x, axisRad: Math.PI / 2 }) as const;
const lineShape = (eye: "L" | "R", ax: "x" | "y") => ({ kind: "raster", rows: 1, rowUs: Math.round(T * 1.12), blankUs: 0, flybackUs: 8000, ampXRad: LPX / 2 / PXV[eye][ax], ampYRad: 0, axisRad: ax === "x" ? 0 : Math.PI / 2 }) as const;

const RANGE_D = Math.floor(120 * D);
const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
const device = new Device(await sim.pty());
try {
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  const serials: [number, number, number] = [201, 202, 203];
  const ids = { L: recordId("mirror-L"), R: recordId("mirror-R") };
  await commitRecord(device, mirrorRecordBytes(records[0], "L", serials[0], ids.L)); await sleep(110);
  await commitRecord(device, mirrorRecordBytes(records[1], "R", serials[1], ids.R)); await sleep(110);
  await commitRecord(device, bindingRecordBytes(serials, ids, recordId("binding"))); await sleep(110);
  assert.deepEqual((await device.bind({ serials })).results, ["match", "match", "match"]);
  const granted = await device.enable({ profile: PROFILE });
  for (const eye of ["L", "R"] as const) await sim.ctl(`strobe ${eye} 30 ${T - 20} 5`);
  const m = open(device);
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  const t00 = steadyNowNs();
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => { faults.push(f); console.log("FAULT", ((Number(f.atNs - t00)) / 1e6).toFixed(1), f.source, f.kind, f.lane, f.detail, f.value); });
  m.setProfile(granted.profile);
  m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records }, limits: { rangeD: RANGE_D }, id: "edge" });
  m.setReadout({ L: 6640, R: 6640 });
  const home = () => { for (const eye of ["L", "R"] as const) m.follow(eye, { volts: EM.e39[eye] }); };
  home();
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
  await sleep(300);
  let worst = 0, worstCmd = 0;
  let poll = true;
  const watch = (async () => { while (poll) { const p = m.poseAt(steadyNowNs()); for (const s of [p?.left, p?.right]) { if (s?.mirror) worst = Math.max(worst, Math.abs(s.mirror.d.x), Math.abs(s.mirror.d.y)); if (s) worstCmd = Math.max(worstCmd, Math.abs(s.d.x), Math.abs(s.d.y)); } await sleep(5); } })();
  const visits = (shape: string, keys: string[], shift = { x: 0, y: 0 }): Visit[] => {
    const v: Visit[] = [];
    for (const k of keys) for (const eye of ["L", "R"] as const)
      v.push({ id: v.length, eye, cameras: [eye], target: { volts: { x: EM[k][eye].x + shift.x, y: EM[k][eye].y + shift.y } }, shape: shape === "ring" ? ringShape(eye) : lineShape(eye, shape.slice(4) as "x" | "y"), settleUs: 0, dwellUs: T, pulseUs: T, ...(shape === "ring" ? {} : { fastest: true, sweepToleranceD: 8 }) } as Visit);
    return v;
  };
  const planFaults = () => faults.filter((f) => f.source === "planner" && f.kind === "plan").length;
  const streaming = () => m.probe().lanes.every((l) => l.state === "streaming");

  // Run 12: ring and line tours replaced every 350-1100 ms, with follows.
  const seq: [string, string[]?][] = [["ring", ["e39", "e57"]], ["liney", KEYS], ["ring", ["e39", "e57"]], ["ring", KEYS], ["follow"], ["ring", ["e21", "e39", "e57"]], ["liney", KEYS], ["follow"], ["linex", ["e21", "e39", "e57"]], ["ring", KEYS], ["follow"]];
  let seed = Number(process.env.SEED ?? 1);
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  m.visits(visits("ring", KEYS), { repeat: true });
  await sleep(2000);
  const storm = m.probe().underruns;
  for (let i = 0; i < 22; i++) {
    const [kind, keys] = seq[i % seq.length];
    if (kind === "follow") home();
    else m.visits(visits(kind, keys!), { repeat: true });
    await sleep(350 + Math.floor(rnd() * 750));
  }
  const stormUnderruns = m.probe().underruns - storm;
  console.log("storm: worst mirror", (worst / D).toFixed(1), "V, command", (worstCmd / D).toFixed(1), "V, underruns", stormUnderruns, "plan faults", planFaults());

  // Replacements whose shapes reach the range edge: accepted within it, or
  // refused at the call.
  const edge: [string, string[], { x: number; y: number }][] = [];
  for (let i = 0; i < 16; i++) {
    const shape = ["ring", "liney", "linex"][i % 3];
    const reach = shape === "ring" ? RPX / 27 : shape === "liney" ? LPX / 2 / 27 : 0;
    const y = (rnd() < 0.5 ? -1 : 1) * (120 - reach - 15 + 20 * rnd()) - 15;
    edge.push([shape, shape === "linex" ? ["e21", "e39", "e57"] : ["e39", "e57"], { x: 0, y }]);
  }
  let accepted = 0, refusedAtCall = 0;
  for (const [shape, keys, shift] of edge) {
    try { m.visits(visits(shape, keys, shift), { repeat: true }); accepted++; } catch (e: any) { refusedAtCall++; }
    await sleep(300 + Math.floor(rnd() * 500));
    if (rnd() < 0.3) { home(); await sleep(200); }
  }
  const rangeFaults = faults.filter((f) => f.kind === "plan" && f.detail === "Range").length;
  console.log("edge: accepted", accepted, "refused", refusedAtCall, "worst mirror", (worst / D).toFixed(1), "V, command", (worstCmd / D).toFixed(1), "V, Range plan faults", rangeFaults);

  // A lane left outside its range (a wider one, then narrowed) comes back.
  poll = false; await watch;
  m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records }, limits: { rangeD: Math.floor(126 * D) }, id: "wide" });
  for (const eye of ["L", "R"] as const) m.follow(eye, { volts: { x: EM.e39[eye].x, y: -124 } });
  await waitUntil(() => { const p = m.poseAt(steadyNowNs()); return !!p && Math.abs(p.left!.d.y) > RANGE_D + D && Math.abs(p.right!.d.y) > RANGE_D + D; }, 3000, "lanes outside the narrowed range");
  // Narrowed, the follow there no longer draws: its fault holds the lanes.
  m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records }, limits: { rangeD: RANGE_D }, id: "edge" });
  await sleep(300);
  const before = planFaults();
  home();
  await waitUntil(() => { const p = m.poseAt(steadyNowNs()); return !!p && [p.left, p.right].every((q) => q && Math.abs(q.d.y - EM.e39[q === p.left ? "L" : "R"].y * D) < 2 * D); }, 3000, "back from outside the range");
  m.visits(visits("ring", ["e39", "e57"]), { repeat: true });
  await sleep(600);
  assert.ok(streaming(), "lanes stream after the return");
  assert.equal(planFaults(), before, "no plan faults on the return");
  home();
  await sleep(300);

  const p = m.probe();
  console.log("end: underruns", p.underruns, "plan faults", planFaults(), JSON.stringify(faults.filter((f) => f.kind !== "underrun").map((f) => [f.source, f.kind, f.detail])));
  assert.ok(worst <= RANGE_D, `mirror within the range (${(worst / D).toFixed(1)} V)`);
  assert.ok(worstCmd <= RANGE_D, `commands within the range (${(worstCmd / D).toFixed(1)} V)`);
  assert.ok(stormUnderruns <= 2, `storm underruns ${stormUnderruns}`);
  // A list accepted at its call may still meet the edge from where the
  // lanes stand when it starts: the lane holds, inside the range.
  assert.ok(rangeFaults <= 1, `Range plan faults at the edge: ${rangeFaults}`);
  assert.ok(streaming(), "lanes stream at the end");
  m.close();
} finally {
  device.close();
  await sim.quit();
}
