// On the simulated rig of run 17 (the rig's cubic eye models and records, a
// 100 V range): tracked line, ring and point tours on a strip segment moving
// like the idle animation, a sine and a fast triangle, fed through the IMM
// as the rig does, and volts tours started from poses at the range's corners.
// The command and the modelled mirror never leave the range, no accepted
// list draws a Range plan fault, and nothing strays farther than EXCURSION_V
// from the convex hull of the visits' paths (every shape at every position
// its target took) and the pose the tour started from: a line's run-up eases
// in over two resonance periods, about 9 V before the start of a 2.9 V/ms
// row. In the baseline profile a line's run-up eases in over about 9.5 ms,
// long enough for the fitted cubics to follow its command through the
// 120 Hz filter, about 13 V before the start of the row: RIDE_V.
// virtual
// timeout-s: 600
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { steadyNowNs, Tracker } from "core";
import { Device } from "core/Controller";
import { type MirrorRecord, type MotionFault, type Visit, open } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./support/motion-controller-records.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
const D = 65535 / 400;
const RANGE_D = Math.floor(100 * D);
const EXCURSION_V = 11, RIDE_V = 15;
const PROFILE = (process.env.PROFILE ?? "lifted") as "lifted" | "baseline";
const ONLY = process.env.ONLY;
const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = (hz: number, q: number) => ({ resonanceHz: bounds(hz, 0.02), q: bounds(q, 0.25), gainRadPerVolt: bounds(1 / 1100, 0.1), delayUs: { value: 25, min: 0, max: 200 }, tiltLimitRad: 0.2 });
const recordOf = (x: [number, number], y: [number, number]): MirrorRecord => ({ x: axis(...x), y: axis(...y), filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 }, voltageLimit: 170, slewVoltsPerMs: 8 });
const records: [MirrorRecord, MirrorRecord] = [recordOf([319.64, 29.65], [317.71, 27.85]), recordOf([328.67, 28.69], [327.34, 27.79])];
// The rig's fitted cubics (terms x³ x²y xy² y³ x² xy y² x y 1), angle to volts.
const A2V = {
  L: { x: [205.64786812361902, 0, 0, 0, 45.91182980003676, 0, 0, 589.2678932556634, 0, 14.259203749935216], y: [-2.8328733427968533, 0, 0, 225.72607225139527, -0.6324519672713238, 0, 0, -8.117377154471443, 670.0910600447768, -1.6905874991465608] },
  R: { x: [203.6768266919951, 0, 0, 0, 23.900273097118095, 0, 0, 598.978177288157, 0, -17.19231064179874], y: [0.8013303044447078, 0, 0, 226.00402803000603, 0.09403138014291508, 0, 0, 2.356573268343769, 670.9162003596979, -1.9673037806395113] },
};
const V2A = {
  L: { x: [-1.6204739471514558e-9, 0, 0, 0, -1.4623754077907577e-7, 0, 0, 0.001702191815796572, 0, -0.024246262472404582], y: [0, -6.09938545434535e-13, -4.470031938024186e-11, -1.0873843122578199e-9, -8.913360250243858e-13, -1.323177864861721e-10, -4.848549803689327e-9, 0.00002055562471040993, 0.0014922458066073013, 0.0022295991808157587] },
  R: { x: [-1.4888592920260746e-9, 0, 0, 0, -1.8352550492196153e-7, 0, 0, 0.001664249632035998, 0, 0.02865378574984874], y: [0, -4.957309593205977e-14, 1.2720208735289612e-11, -1.0834172273630258e-9, -9.211046575402637e-14, 4.787359019641379e-11, -6.142063563880006e-9, -0.000005863569343485279, 0.0014904063441414683, 0.002831203961902591] },
};
type Eye = "L" | "R";
type V2 = { x: number; y: number };
const cubic = (c: number[], p: V2) => { const { x, y } = p; return c[0] * x ** 3 + c[1] * x * x * y + c[2] * x * y * y + c[3] * y ** 3 + c[4] * x * x + c[5] * x * y + c[6] * y * y + c[7] * x + c[8] * y + c[9]; };
const volts = (eye: Eye, a: V2): V2 => ({ x: cubic(A2V[eye].x, a), y: cubic(A2V[eye].y, a) });
// The wide camera: focal length and centre, px.
const F = 2000, CX = 720, CY = 540;
const KF = { L: 9.314431467791273, R: 9.09107627384809 };
const dirOf = (p: V2): V2 => ({ x: Math.atan((p.x - CX) / F), y: Math.atan((p.y - CY) / F) });
const T = 12300, READOUT = 8640;
const ampRad = (eye: Eye, px: number) => Math.atan(px / KF[eye] / F);
const lineOf = (eye: Eye, ax: "x" | "y") => ({ kind: "raster", rows: 1, rowUs: Math.round(T * 1.12), blankUs: 0, flybackUs: 8000, ampXRad: ampRad(eye, 550), ampYRad: 0, axisRad: ax === "x" ? 0 : Math.PI / 2 }) as const;
const ringOf = (eye: Eye) => ({ kind: "ring", periodUs: T, ampRad: ampRad(eye, 330) }) as const;
type ShapeName = "linex" | "liney" | "ring" | "point";
const shapeOf = (eye: Eye, s: ShapeName) => (s === "point" ? undefined : s === "ring" ? ringOf(eye) : lineOf(eye, s === "linex" ? "x" : "y"));
// Shape offsets, rad, sampled along the path.
const offsets = (eye: Eye, s: ShapeName): V2[] => {
  const shape = shapeOf(eye, s);
  if (!shape) return [{ x: 0, y: 0 }];
  const out: V2[] = [];
  for (let i = 0; i < 48; i++) {
    if (shape.kind === "ring") { const a = (2 * Math.PI * i) / 48; out.push({ x: shape.ampRad * Math.cos(a), y: shape.ampRad * Math.sin(a) }); }
    else { const u = -1 + (2 * i) / 47; out.push({ x: shape.ampXRad * u * Math.cos(shape.axisRad), y: shape.ampXRad * u * Math.sin(shape.axisRad) }); }
  }
  return out;
};
const cross = (o: V2, a: V2, b: V2) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
const hullOf = (points: V2[]): V2[] => {
  const p = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const lower: V2[] = [], upper: V2[] = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower.at(-2)!, lower.at(-1)!, q) <= 0) lower.pop(); lower.push(q); }
  for (const q of [...p].reverse()) { while (upper.length >= 2 && cross(upper.at(-2)!, upper.at(-1)!, q) <= 0) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
};
const segDist = (q: V2, a: V2, b: V2) => {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / L)) : 0;
  return Math.hypot(q.x - a.x - t * dx, q.y - a.y - t * dy);
};
const outside = (hull: V2[], q: V2) => {
  if (hull.length === 1) return Math.hypot(q.x - hull[0].x, q.y - hull[0].y);
  let inside = hull.length >= 3, d = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    if (cross(a, b, q) < 0) inside = false;
    d = Math.min(d, segDist(q, a, b));
  }
  return inside ? 0 : d;
};

const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
const device = new Device(await sim.pty());
const rows: string[] = [];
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
  const faults: MotionFault[] = [];
  const t00 = steadyNowNs();
  m.onFault((f) => { faults.push(f); if (process.env.VERBOSE) console.log("FAULT", (Number(f.atNs - t00) / 1e6).toFixed(1), f.source, f.kind, f.lane, f.detail, f.value, f.index); });
  m.setProfile(granted.profile);
  m.setCalibration({ eyeModels: [{ a2v: A2V.L, v2a: V2A.L }, { a2v: A2V.R, v2a: V2A.R }], geometry: { baselineMm: 0, shiftRad: 0 }, limits: { rangeD: RANGE_D }, mirror: { records }, id: "rig17" });
  m.setReadout({ L: READOUT, R: READOUT });
  const home = (v?: { L: V2; R: V2 }) => { for (const eye of ["L", "R"] as const) v ? m.follow(eye, { volts: v[eye] }) : m.follow(eye, { angles: dirOf({ x: 765, y: 590 }) }); };
  home();
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
  await sleep(300);

  // Pose samples, volts, of both eyes, from `poseAt`.
  type Sample = { eye: Eye; cmd: V2; mirror?: V2 };
  let samples: Sample[] = [], poll = true;
  const watch = (async () => {
    while (poll) {
      try {
        const p = m.poseAt(steadyNowNs());
        for (const [eye, s] of [["L", p?.left], ["R", p?.right]] as const)
          if (s) samples.push({ eye, cmd: { x: s.d.x / D, y: s.d.y / D }, mirror: s.mirror ? { x: s.mirror.d.x / D, y: s.mirror.d.y / D } : undefined });
      } catch {}
      await sleep(3);
    }
  })();
  let worstCmd = 0, worstMirror = 0, worstExcursion = 0, acceptedRangeFaults = 0;
  const strays: string[] = [];
  // Judges the samples since the case began against the hull of `paths`.
  const judge = (name: string, paths: Record<Eye, V2[]>, f0: number, refused: boolean, bound = EXCURSION_V) => {
    let cmd = 0, mir = 0, exc = 0, at = "";
    for (const eye of ["L", "R"] as const) {
      const hull = hullOf(paths[eye]);
      for (const s of samples.filter((q) => q.eye === eye)) {
        cmd = Math.max(cmd, Math.abs(s.cmd.x), Math.abs(s.cmd.y));
        if (s.mirror) mir = Math.max(mir, Math.abs(s.mirror.x), Math.abs(s.mirror.y));
        for (const q of [s.cmd, s.mirror]) {
          if (!q) continue;
          const d = outside(hull, q);
          if (d > exc) { exc = d; at = `${eye} (${q.x.toFixed(1)}, ${q.y.toFixed(1)})`; }
        }
      }
    }
    // A track sample whose shape would leave the range is refused (lane and
    // visit index): the target's own reach, not the plan's.
    const reachable = (["L", "R"] as const).every((eye) => paths[eye].every((q) => Math.max(Math.abs(q.x), Math.abs(q.y)) * D < RANGE_D - D));
    const range = refused ? 0 : faults.slice(f0).filter((f) => f.source === "planner" && f.kind === "plan" && f.detail === "Range" && !(f.lane != null && (f.index ?? -1) >= 0)).length;
    const kinds: Record<string, number> = {};
    for (const f of faults.slice(f0)) { const k = `${f.kind}/${f.detail}/${f.lane ?? "-"}`; kinds[k] = (kinds[k] ?? 0) + 1; }
    rows.push(`${name.padEnd(30)}${reachable ? "" : " (target out of range)"} cmd ${cmd.toFixed(2)} V mirror ${mir.toFixed(2)} V excursion ${exc.toFixed(1)} V at ${at} | ${refused ? "refused at call " : ""}${JSON.stringify(kinds)}`);
    worstCmd = Math.max(worstCmd, cmd); worstMirror = Math.max(worstMirror, mir); worstExcursion = Math.max(worstExcursion, exc);
    acceptedRangeFaults += range;
    if (exc > bound) strays.push(`${name}: ${exc.toFixed(1)} V > ${bound} V`);
  };

  // Strip motions, wide px of the segment's centre at time s.
  type Motion = { name: string; x: (s: number) => number };
  const idle: Motion = { name: "idle", x: (s) => 769 - 194 * Math.cos(Math.PI * s) };
  const sine: Motion = { name: "sine", x: (s) => 765 + 150 * Math.sin(Math.PI * s) };
  const tri: Motion = { name: "tri250", x: (s) => { const A = 150, P = (4 * A) / 250, u = ((s % P) + P) % P; return u < P / 2 ? 615 + 250 * u : 915 - 250 * (u - P / 2); } };
  const tracked = async (shape: ShapeName, motion: Motion, start?: { L: V2; R: V2 }) => {
    const name = `track ${shape}/${motion.name}${start ? " from corner" : ""}`;
    if (ONLY && !name.includes(ONLY)) return;
    home(start); await sleep(400);
    const imm = Tracker.createImmPredictor({ rateHz: 600, name: "range-imm" });
    imm.setParams({ frame: { fx: F, fy: F, cx: CX, cy: CY }, maxAgeMs: 100 });
    const LAG_MS = 20, Y = 590.5;
    let feeding = true, seq = 0;
    const t0 = Date.now();
    const visited: Record<Eye, V2[]> = { L: [], R: [] };
    const atPx = (s: number) => ({ x: motion.x(s), y: Y });
    const feed = (async () => {
      while (feeding) {
        const s = (Date.now() - t0 - LAG_MS) / 1e3, p = atPx(s);
        imm.ingest({ found: true, center: p, bbox: { x: p.x - 13, y: p.y - 5, width: 26, height: 10 }, seq: seq++, deviceTimestamp: steadyNowNs() - BigInt(LAG_MS * 1e6) });
        await sleep(10);
      }
    })();
    await sleep(300);
    const unlink = m.linkTrack(10, imm);
    await sleep(200);
    const f0 = faults.length;
    samples = [];
    const pose = m.poseAt(steadyNowNs());
    if (pose?.left) visited.L.push({ x: pose.left.d.x / D, y: pose.left.d.y / D });
    if (pose?.right) visited.R.push({ x: pose.right.d.x / D, y: pose.right.d.y / D });
    const visits: Visit[] = (["L", "R"] as const).map((eye, id) => {
      const sh = shapeOf(eye, shape);
      return { id, eye, cameras: [eye], target: { track: 10 }, ...(sh ? { shape: sh } : {}), settleUs: 0, dwellUs: shape.startsWith("line") ? 0 : T, pulseUs: T, ...(shape.startsWith("line") ? { fastest: true, sweepToleranceD: 8 } : {}) } as Visit;
    });
    let refused = false;
    try { await m.visits(visits, { repeat: true }); } catch { refused = true; }
    const s0 = (Date.now() - t0) / 1e3;
    await sleep(3000);
    const s1 = (Date.now() - t0) / 1e3;
    for (let s = s0 - 0.2; s <= s1; s += 0.01)
      for (const eye of ["L", "R"] as const) for (const o of offsets(eye, shape)) { const a = dirOf(atPx(s)); visited[eye].push(volts(eye, { x: a.x + o.x, y: a.y + o.y })); }
    judge(name, visited, f0, refused);
    unlink(); feeding = false; await feed; imm.release();
  };
  // Volts tours: the rig's emitters, entered from `start`.
  const EM = { L: [-26.53, 0.52, 27.71, 54.59, 82.49].map((x) => ({ x, y: 15 })), R: [-58.64, -31.36, -3.73, 24.15, 51.62].map((x) => ({ x, y: 15 })) };
  const voltsTour = async (shape: ShapeName, keys: number[], start: { L: V2; R: V2 }, label: string) => {
    const name = `volts ${shape} ${label}`;
    if (ONLY && !name.includes(ONLY)) return;
    home(start); await sleep(500);
    const f0 = faults.length;
    samples = [];
    const visited: Record<Eye, V2[]> = { L: [start.L], R: [start.R] };
    const visits: Visit[] = [];
    for (const k of keys) for (const eye of ["L", "R"] as const) {
      const sh = shapeOf(eye, shape);
      const target = EM[eye][k];
      const a0 = volts(eye, { x: 0, y: 0 });
      // Volts targets take their shapes in volts: the rad offsets at the rig's slope.
      for (const o of offsets(eye, shape)) { const v = volts(eye, o); visited[eye].push({ x: target.x + v.x - a0.x, y: target.y + v.y - a0.y }); }
      visits.push({ id: visits.length, eye, cameras: [eye], target: { volts: target }, ...(sh ? { shape: { ...sh, ...(sh.kind === "ring" ? { ampRad: volts(eye, { x: sh.ampRad, y: 0 }).x - a0.x } : { ampXRad: volts(eye, { x: sh.ampXRad, y: 0 }).x - a0.x }) } } : {}), settleUs: 0, dwellUs: shape.startsWith("line") ? 0 : T, pulseUs: T, ...(shape.startsWith("line") ? { fastest: true, sweepToleranceD: 8 } : {}) } as Visit);
    }
    let refused = false;
    try { await m.visits(visits, { repeat: true }); } catch { refused = true; }
    await sleep(2000);
    judge(name, visited, f0, refused, PROFILE === "baseline" && shape.startsWith("line") ? RIDE_V : EXCURSION_V);
  };

  const corners: [string, { L: V2; R: V2 }][] = [
    ["from (+95, +95)", { L: { x: 95, y: 95 }, R: { x: 95, y: 95 } }],
    ["from (-95, -95)", { L: { x: -95, y: -95 }, R: { x: -95, y: -95 } }],
    ["from (+95, -60)", { L: { x: 95, y: -60 }, R: { x: 60, y: -95 } }],
  ];
  for (const shape of ["linex", "liney", "ring", "point"] as const) await tracked(shape, idle);
  for (const shape of ["liney", "ring"] as const) { await tracked(shape, sine); await tracked(shape, tri); }
  await tracked("liney", idle, corners[0][1]);
  for (const [label, start] of corners)
    for (const shape of ["liney", "linex", "ring"] as const) await voltsTour(shape, [1, 2, 3], start, label);
  await voltsTour("linex", [3, 4], corners[0][1], "outer, from (+95, +95)");
  home(); await sleep(400);
  poll = false; await watch;
  for (const r of rows) console.log(r);
  console.log(`${PROFILE}: worst command ${worstCmd.toFixed(2)} V, mirror ${worstMirror.toFixed(2)} V (range ${(RANGE_D / D).toFixed(2)} V); farthest excursion ${worstExcursion.toFixed(1)} V; Range faults on accepted lists ${acceptedRangeFaults}`);
  assert.ok(worstCmd * D <= RANGE_D, `command within the range: ${worstCmd.toFixed(2)} V`);
  assert.ok(worstMirror * D <= RANGE_D, `mirror within the range: ${worstMirror.toFixed(2)} V`);
  assert.deepEqual(strays, [], "excursions from the visits' paths");
  assert.equal(acceptedRangeFaults, 0, "Range plan faults on accepted lists");
  assert.ok(m.probe().lanes.every((l) => l.state === "streaming"), "lanes stream at the end");
  m.close();
} finally {
  device.close();
  await sim.quit();
}
