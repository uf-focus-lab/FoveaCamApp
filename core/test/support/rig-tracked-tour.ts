// The rig of runs 23-26 on the firmware simulator: the fitted cubic eye
// models (s23), the measured mirror records, a 100 V range, 8640 µs readouts,
// and a segment of the wide strip moving on a 2 s sine (±195 px around 768
// px: 181 V/s peak on L) fed as a track at 100 Hz, as JS samples with noise
// and latency or through the native IMM brick, with a repeating tour of one
// visit per eye on it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MirrorRecord, type MotionFault, type MotionProbe, type Visit, open } from "core/Motion";
import { createImmPredictor } from "core/Tracker";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./motion-controller-records.ts";
import { FORGOTTEN_MS, SURVIVED_STALL_MS, watchHost } from "./host-stall.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./sim.ts";

type Cubic = { x: number[]; y: number[] };
type Models = { F: number; CX: number; CY: number; eyes: Record<"L" | "R", { kf: number; a2v: Cubic; v2a: Cubic }> };
const MODELS: Models = JSON.parse(readFileSync(new URL("./rig-s23-eye-models.json", import.meta.url), "utf8"));
export const { F, CX, CY } = MODELS;
const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../../test/build/fovea-fw-sim", import.meta.url));
const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = (hz: number, q: number) => ({ resonanceHz: bounds(hz, 0.02), q: bounds(q, 0.25), gainRadPerVolt: bounds(1 / 1100, 0.1), delayUs: { value: 25, min: 0, max: 200 }, tiltLimitRad: 0.2 });
const recordOf = (x: [number, number], y: [number, number]): MirrorRecord => ({ x: axis(...x), y: axis(...y), filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 }, voltageLimit: 170, slewVoltsPerMs: 8 });
const records: [MirrorRecord, MirrorRecord] = [recordOf([319.64, 29.65], [317.71, 27.85]), recordOf([328.67, 28.69], [327.34, 27.79])];
export const D = 163.8375;
export const T = 12300, READOUT = 8640, RANGE_D = Math.floor(100 * 65535 / 400);
const EYES = ["L", "R"] as const;
export type Eye = (typeof EYES)[number];

export const dirOf = (px: { x: number; y: number }) => ({ x: Math.atan((px.x - CX) / F), y: Math.atan((px.y - CY) / F) });
const pxOf = (rad: number) => CX + F * Math.tan(rad);
const ampRad = (eye: Eye, px: number) => Math.atan(px / MODELS.eyes[eye].kf / F);
export type ShapeName = "point" | "liney" | "linex" | "ring";
const shapeOf = (eye: Eye, shape: ShapeName) =>
  shape === "point" ? undefined
  : shape === "ring" ? { kind: "ring", periodUs: T, ampRad: ampRad(eye, 330) } as const
  : { kind: "raster", rows: 1, rowUs: Math.round(T * 1.12), blankUs: 0, flybackUs: 8000, ampXRad: ampRad(eye, 550), ampYRad: 0, axisRad: shape === "linex" ? 0 : Math.PI / 2 } as const;
export const visitsOn = (track: number, shape: ShapeName, eyes: readonly Eye[] = EYES): Visit[] =>
  eyes.map((eye, id) => {
    const s = shapeOf(eye, shape);
    const line = shape === "liney" || shape === "linex";
    return { id, eye, cameras: [eye], target: { track }, ...(s ? { shape: s } : {}), settleUs: 0, dwellUs: line ? 0 : T, pulseUs: T, ...(line ? { fastest: true, sweepToleranceD: 8 } : {}) } as Visit;
  });

// The segment's x in wide px, t seconds into its motion: a 2 s sine, or a
// triangle at `speedPxS` (the strip's tri250 runs at 1280 px/s), both
// starting at `phase` of their period.
const MC = 768, W = Math.PI;
export type Motion = "sine" | "tri";
export const segmentAt = (t: number, phase: number, amplitudePx = 195, motion: Motion = "sine", speedPxS = 1280) => {
  if (motion === "sine") return { x: MC + amplitudePx * Math.sin(W * t + phase), v: amplitudePx * W * Math.cos(W * t + phase) };
  const P = (4 * amplitudePx) / speedPxS, u = (((t / P + phase / (2 * Math.PI)) % 1) + 1) % 1;
  return u < 0.5 ? { x: MC - amplitudePx + 4 * amplitudePx * u, v: speedPxS } : { x: MC + amplitudePx - 4 * amplitudePx * (u - 0.5), v: -speedPxS };
};

export type Feed = "set" | "imm";
export type CaseOptions = {
  shape: ShapeName;
  feed: Feed;
  // The sine's phase at the tour's start, rad, and its amplitude (default
  // 195 px).
  phase: number;
  amplitudePx?: number;
  motion?: Motion;
  speedPxS?: number;
  // The track has a sample when the tour starts; otherwise its first comes
  // `unlockedMs` later.
  locked: boolean;
  unlockedMs?: number;
  seconds: number;
  rateHz?: number;
  eyes?: readonly Eye[];
};
export type CaseResult = {
  ok: Record<Eye, number>;
  okLate: Record<Eye, number>;
  statuses: Record<string, number>;
  faults: Record<string, number>;
  planFaults: number;
  underruns: number;
  restarts: number;
  // How far the simulated controller was behind the wall clock, ms.
  simBehind: { worst: number; mean: number; withheld: number };
  planning: MotionProbe["planning"];
  ageMs: number[];
  errPx: number[];
  revisions: number[];
  refusedAtCall: string | null;
  // Probes (every 250 ms) that found a lane faulted, and the largest
  // command or modelled mirror, V, while the case ran.
  faultedProbes: number;
  peakV: number;
  // Exposures that skipped their visit, and samples the stream took moved
  // inward rather than refuse.
  skipped: number;
  shifts: number;
  // Per Ok exposure on a track, wide px along x: the segment's centre at the
  // window's middle, the centre drawn and, for a sample moved inward, how
  // far (null otherwise).
  aims: { eye: Eye; truePx: number; drawnPx: number; shiftPx: number | null }[];
};

/** The command and the modelled mirror stay within this. */
export const CAP_V = 98.05;
/** What no starvation of the host excuses. */
export const guardFault = (kind: string) => /^(guardClamped|refused)\//.test(kind);

const quantile = (a: number[], f: number) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * f))] : NaN;
export const med = (a: number[]) => quantile(a, 0.5);
export const p95 = (a: number[]) => quantile(a, 0.95);

type EyeModel = { a2v: Cubic; v2a: Cubic };

/** `eyeModels` replace the s23 fits, e.g. a rig's current calibration;
 *  `controllerTiltRad` narrows the tilt limit of the records the controller
 *  guards with, while the host plans with the measured ones. */
export async function openRig(profile: "lifted" | "baseline", eyeModels?: Record<Eye, EyeModel>, controllerTiltRad?: number) {
  const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
  const device = new Device(await sim.pty());
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  const serials: [number, number, number] = [201, 202, 203];
  const ids = { L: recordId("mirror-L"), R: recordId("mirror-R") };
  const narrow = (r: MirrorRecord): MirrorRecord => controllerTiltRad === undefined ? r
    : { ...r, x: { ...r.x, tiltLimitRad: controllerTiltRad }, y: { ...r.y, tiltLimitRad: controllerTiltRad } };
  await commitRecord(device, mirrorRecordBytes(narrow(records[0]), "L", serials[0], ids.L)); await sleep(110);
  await commitRecord(device, mirrorRecordBytes(narrow(records[1]), "R", serials[1], ids.R)); await sleep(110);
  await commitRecord(device, bindingRecordBytes(serials, ids, recordId("binding"))); await sleep(110);
  await device.bind({ serials });
  const granted = await device.enable({ profile });
  for (const eye of EYES) await sim.ctl(`strobe ${eye} 30 ${T - 20} 5`);
  const m = open(device);
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  const t00 = steadyNowNs();
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => { faults.push(f); if (process.env.VERBOSE) console.log("FAULT", (Number(f.atNs - t00) / 1e6).toFixed(1), f.source, f.kind, f.lane, f.detail, f.index, f.value); });
  m.setProfile(granted.profile);
  const em = (eye: Eye) => eyeModels?.[eye] ?? { a2v: MODELS.eyes[eye].a2v, v2a: MODELS.eyes[eye].v2a };
  const calibration = { eyeModels: [em("L"), em("R")], geometry: { baselineMm: 0, shiftRad: 0 }, mirror: { records }, limits: { rangeD: RANGE_D }, id: `rig-s23-${profile}` };
  m.setCalibration(calibration as never);
  m.setReadout({ L: READOUT, R: READOUT });
  const home = () => { for (const eye of EYES) m.follow(eye, { angles: dirOf({ x: 765, y: 590 }) }); };
  home();
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
  await sleep(300);
  let worst = 0, caseWorst = 0, poll = true;
  const watch = (async () => {
    while (poll) {
      const p = m.poseAt(steadyNowNs());
      for (const s of [p?.left, p?.right]) {
        if (s?.mirror) caseWorst = Math.max(caseWorst, Math.abs(s.mirror.d.x), Math.abs(s.mirror.d.y));
        if (s) caseWorst = Math.max(caseWorst, Math.abs(s.d.x), Math.abs(s.d.y));
        worst = Math.max(worst, caseWorst);
      }
      await sleep(5);
    }
  })();
  let nextTrack = 100;
  let seed = Number(process.env.SEED ?? 7);
  const gauss = () => {
    let s = 0;
    for (let i = 0; i < 6; i++) s += (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    return (s - 3) * Math.SQRT2;
  };

  const host = watchHost();
  // Flies again, twice at most, what the machine starved the host or the
  // simulator in, unless it did what no starvation excuses. Every flight's
  // own result is printed. A case that does something of its own while it
  // flies calls `fly`.
  let flownAgain = 0;
  async function run(o: CaseOptions, again = 2): Promise<CaseResult> {
    const startMs = host.nowMs();
    const r = await fly(o);
    const hostMs = host.worst(startMs), simMs = r.simBehind.withheld;
    if (Math.max(hostMs, simMs) <= SURVIVED_STALL_MS) return r;
    const wrong = !!r.refusedAtCall || !!r.planFaults || r.peakV > CAP_V || Object.keys(r.faults).some(guardFault);
    const last = wrong || !again;
    console.log(`starved flight ${3 - again} of 3: the system withheld the processor from the host for ${hostMs.toFixed(0)} ms, from the simulator for ${simMs.toFixed(0)} ms (the slowest plan took ${(r.planning.maxUs / 1000).toFixed(1)} ms); ` +
      `${JSON.stringify(r.statuses)} ${JSON.stringify(r.faults)} underruns ${r.underruns} restarts ${r.restarts} age ${med(r.ageMs).toFixed(0)}/${p95(r.ageMs).toFixed(0)} ms peak ${r.peakV.toFixed(2)} V${r.refusedAtCall ? ` refused ${r.refusedAtCall}` : ""}: ${last ? "judged as it is" : "flown again"}`);
    if (last) return r;
    flownAgain++;
    await sleep(FORGOTTEN_MS);
    return run(o, again - 1);
  }

  async function fly(o: CaseOptions): Promise<CaseResult> {
    home();
    await sleep(300);
    const id = nextTrack++;
    const rate = o.rateHz ?? 100;
    const latencyMs = o.feed === "imm" ? 10 : 20;
    let t0 = steadyNowNs();
    const truth = (ns: bigint) => segmentAt(Number(ns - t0) / 1e9, o.phase, o.amplitudePx, o.motion, o.speedPxS);
    const imm = o.feed === "imm" ? createImmPredictor({ rateHz: 600, name: `rig-imm-${id}` }) : null;
    imm?.setParams({ frame: { fx: F, fy: F, cx: CX, cy: CY }, maxAgeMs: 100 });
    const unlink = imm ? m.linkTrack(id, imm) : null;
    let seq = 0;
    const send = () => {
      const at = steadyNowNs() - BigInt(latencyMs * 1e6);
      const s = truth(at);
      const x = s.x + 0.7 * gauss(), y = 590 + 0.7 * gauss();
      if (imm) {
        imm.ingest({ found: true, center: { x, y }, bbox: { x: x - 13, y: y - 5, width: 26, height: 10 }, seq: seq++, deviceTimestamp: at } as never);
        return;
      }
      const v = s.v + 40 * gauss();
      try {
        m.setTrack(id, { direction: dirOf({ x, y }), velocity: { x: v / F, y: 0 }, atNs: at, maxAgeUs: 100_000 });
      } catch { /* refusals arrive as faults */ }
    };
    const f0 = faults.length, e0 = exposures.length, p0 = m.probe();
    let feeding = true;
    const startAfter = o.locked ? 0 : (o.unlockedMs ?? 300);
    const feed = (async () => {
      if (o.locked) for (let k = 0; k < 3; k++) { send(); await sleep(1000 / rate); }
      else await sleep(startAfter);
      while (feeding) { send(); await sleep(1000 / rate); }
    })();
    if (o.locked) await sleep(40);
    t0 = steadyNowNs();
    let refusedAtCall: string | null = null;
    try { await m.visits(visitsOn(id, o.shape, o.eyes), { repeat: true }); } catch (e: any) { refusedAtCall = `${e.code} ${e.message}`; }
    const tStart = steadyNowNs();
    await sim.behind();
    caseWorst = 0;
    let faultedProbes = 0;
    for (let k = 0; k < o.seconds * 4; k++) {
      await sleep(250);
      if (m.probe().lanes.some((l) => l.state === "faulted")) faultedProbes++;
      if (process.env.DEBUG) { const q = m.probe(); console.log("PROBE", k, JSON.stringify(q.lanes.map((l) => [l.state, l.program.kind, l.program.revision, Math.round(l.minDepthUs ?? 0)])), "replans", q.replans, "exp", exposures.length - e0, "faults", q.faults, "late", q.lateRetries, "planning", JSON.stringify(q.planning)); }
    }
    const tEnd = steadyNowNs();
    feeding = false;
    await feed;
    const p1 = m.probe();
    const simBehind = await sim.behind();
    const peakV = caseWorst / D;
    home();
    unlink?.();
    imm?.release();
    m.dropTrack(id);
    await sleep(200);
    const recs = exposures.slice(e0);
    const half = tStart + (tEnd - tStart) / 2n;
    const ok = { L: 0, R: 0 }, okLate = { L: 0, R: 0 };
    const statuses: Record<string, number> = {};
    const ageMs: number[] = [], errPx: number[] = [];
    const aims: CaseResult["aims"] = [];
    let skipped = 0;
    for (const r of recs) {
      statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      if (r.status === "Skipped") skipped++;
      if (r.status !== "Ok") continue;
      for (const [eye, side] of [["L", r.left], ["R", r.right]] as const) {
        if (!side) continue;
        ok[eye]++;
        if (side.riseNs != null && side.riseNs >= half) okLate[eye]++;
        if (!side.track || side.riseNs == null || side.fallNs == null) continue;
        ageMs.push(side.track.ageUs / 1000);
        const truePx = truth((side.riseNs + side.fallNs) / 2n).x, drawnPx = pxOf(side.track.direction.x);
        errPx.push(Math.abs(drawnPx - truePx));
        const shift = side.track.shiftRad;
        aims.push({ eye, truePx, drawnPx, shiftPx: shift ? pxOf(side.track.direction.x + shift.x) - drawnPx : null });
      }
    }
    const fs = faults.slice(f0);
    const kinds: Record<string, number> = {};
    for (const f of fs) {
      const k = `${f.kind}/${f.detail}${f.lane != null ? `/${f.lane}` : ""}`;
      kinds[k] = (kinds[k] ?? 0) + 1;
    }
    return {
      ok, okLate, statuses, faults: kinds,
      planFaults: fs.filter((f) => f.source === "planner" && f.kind === "plan").length,
      underruns: p1.underruns - p0.underruns, restarts: p1.restarts - p0.restarts,
      simBehind, planning: p1.planning, ageMs, errPx, revisions: p1.lanes.map((l) => l.program.revision), refusedAtCall,
      faultedProbes, peakV, skipped, shifts: p1.trackShifts - p0.trackShifts, aims,
    };
  }

  async function close() {
    home();
    await sleep(300);
    poll = false;
    await watch;
    console.log(`${flownAgain} flights flown again`);
    await host.close();
    m.close();
    await device.disable();
    device.close();
    await sim.quit();
  }
  // The same calibration under a new ID: the lanes take it as a new one.
  const recalibrate = (id: string) => m.setCalibration({ ...calibration, id } as never);
  return { m, device, sim, exposures, faults, run, fly, close, recalibrate, worst: () => worst / D };
}
