// Line and ring visits on a moving track, on the simulated rig of run 14
// (lifted, 120 V range): track updates accepted, the tour keeps flying, the
// range is never left, and each Ok record reports the centre it was drawn
// around and its sample's age; the pointing error against the true target
// is printed with the lag it amounts to.
import assert from "node:assert/strict";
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
const PROFILE = (process.env.PROFILE ?? "lifted") as "lifted" | "baseline";
const T = 12300, READOUT = 8640;
const RANGE_D = Math.floor(120 * D);
// Identity eye models: a track's direction is volts on both eyes.
const LINE_V = 1100 / 2 / 27.8;
const line = (ax: "x" | "y") => ({ kind: "raster", rows: 1, rowUs: 13776, blankUs: 0, flybackUs: 8000, ampXRad: LINE_V, ampYRad: 0, axisRad: ax === "x" ? 0 : Math.PI / 2 }) as const;
const ring = { kind: "ring", periodUs: T, ampRad: 330 / 27.1 } as const;
const ONLY = process.env.ONLY;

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
  m.onFault((f) => { faults.push(f); if (process.env.VERBOSE) console.log("FAULT", ((Number(f.atNs - t00)) / 1e6).toFixed(1), f.source, f.kind, f.lane, f.detail, f.value); });
  m.setProfile(granted.profile);
  m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records }, limits: { rangeD: RANGE_D }, id: "tracked" });
  m.setReadout({ L: READOUT, R: READOUT });
  const HOME = { x: 20, y: 10 };
  for (const eye of ["L", "R"] as const) m.follow(eye, { volts: HOME });
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
  await sleep(300);

  let worst = 0, worstCmd = 0, poll = true;
  const watch = (async () => { while (poll) { const p = m.poseAt(steadyNowNs()); for (const s of [p?.left, p?.right]) { if (s?.mirror) worst = Math.max(worst, Math.abs(s.mirror.d.x), Math.abs(s.mirror.d.y)); if (s) worstCmd = Math.max(worstCmd, Math.abs(s.d.x), Math.abs(s.d.y)); } await sleep(5); } })();

  // Targets moving along x around HOME: a sine velocity (2 s period, peak
  // 181 V/s) and triangles at 115, 230 and 380 V/s, sampled at 100 Hz.
  type Motion = { name: string; at: (s: number) => { p: number; v: number } };
  const sine: Motion = { name: "sine181", at: (s) => { const w = 2 * Math.PI / 2, A = 181 / w; return { p: -A * Math.cos(w * s), v: 181 * Math.sin(w * s) }; } };
  const triangle = (speed: number): Motion => {
    const A = 25;
    return { name: `tri${speed}`, at: (s) => { const P = 4 * A / speed; const u = ((s % P) + P) % P; return u < P / 2 ? { p: -A + speed * u, v: speed } : { p: A - speed * (u - P / 2), v: -speed }; } };
  };
  const motions = [sine, triangle(115), triangle(230), triangle(380)];
  const shapes: [string, () => Visit[]][] = [
    ["liney", () => (["L", "R"] as const).map((eye, id) => ({ id, eye, cameras: [eye], target: { track: 10 }, shape: line("y"), settleUs: 0, dwellUs: 0, pulseUs: T, fastest: true, sweepToleranceD: 8 }) as Visit)],
    ["linex", () => (["L", "R"] as const).map((eye, id) => ({ id, eye, cameras: [eye], target: { track: 10 }, shape: line("x"), settleUs: 0, dwellUs: 0, pulseUs: T, fastest: true, sweepToleranceD: 8 }) as Visit)],
    ["ring", () => (["L", "R"] as const).map((eye, id) => ({ id, eye, cameras: [eye], target: { track: 10 }, shape: ring, settleUs: 0, dwellUs: T, pulseUs: T }) as Visit)],
  ];
  const rows: string[] = [];
  let failures = 0, planFaults = 0, lost = 0, sinePointing = 0;

  // A scan of the same fastest line from rest, around volts and around a
  // still track, is drawable (run 14: refused Accuracy around the track).
  m.setTrack(10, { direction: HOME, velocity: { x: 0, y: 0 }, atNs: steadyNowNs(), maxAgeUs: 100_000 });
  for (const center of [{ volts: HOME }, { track: 10 }] as const)
    for (const ax of ["y", "x"] as const) {
      for (const eye of ["L", "R"] as const) m.follow(eye, { volts: HOME });
      await sleep(200);
      const u0 = m.probe().underruns, f0 = faults.length;
      try {
        for (const eye of ["L", "R"] as const) m.scan(eye, { shape: line(ax), center, fastest: true, sweepToleranceD: 8 });
        await sleep(400);
        const bad = faults.slice(f0).filter((f) => f.kind === "plan").length + m.probe().underruns - u0;
        rows.push(`scan ${ax} ${JSON.stringify(center)}: ${bad ? `${bad} faults` : "ok"}`);
        if (bad) failures++;
      } catch (e: any) { rows.push(`scan ${ax} ${JSON.stringify(center)}: refused ${e.message}`); failures++; }
    }
  for (const [shapeName, visits] of shapes)
    for (const motion of motions) {
      const name = `${shapeName}/${motion.name}`;
      if (ONLY && !name.includes(ONLY)) continue;
      for (const eye of ["L", "R"] as const) m.follow(eye, { volts: HOME });
      await sleep(300);
      const t0 = steadyNowNs();
      const sample = (ns: bigint) => motion.at(Number(ns - t0) / 1e9);
      const send = () => { const ns = steadyNowNs(); const s = sample(ns); m.setTrack(10, { direction: { x: HOME.x + s.p, y: HOME.y }, velocity: { x: s.v, y: 0 }, atNs: ns, maxAgeUs: 100_000 }); };
      send();
      const p0 = m.probe();
      const f0 = faults.length, e0 = exposures.length, u0 = p0.underruns, r0 = p0.replans, l0 = p0.lateRetries;
      let planMax = 0, leadMax = 0;
      let refusedAtCall = 0;
      try { m.visits(visits(), { repeat: true }); } catch (e: any) { refusedAtCall++; console.log(name, "visits refused:", e.message); }
      const until = Date.now() + 3000;
      while (Date.now() < until) {
        try { send(); } catch { refusedAtCall++; }
        await sleep(10);
        const q = m.probe();
        planMax = Math.max(planMax, q.planning.maxUs);
        leadMax = Math.max(leadMax, q.planning.leadUs);
      }
      const pEnd = m.probe();
      const fs = faults.slice(f0);
      const refusals = fs.filter((f) => f.source === "planner" && f.kind === "plan").length;
      const underruns = m.probe().underruns - u0;
      const recs = exposures.slice(e0);
      // Pointing: the centre each Ok record was drawn around against where
      // the target was at its window's middle, and the sample age.
      const errs: number[] = [], ages: number[] = [];
      for (const r of recs) {
        if (r.status !== "Ok") continue;
        for (const eye of [r.left, r.right]) {
          if (!eye?.track || eye.riseNs == null || eye.fallNs == null) continue;
          const mid = (eye.riseNs + eye.fallNs) / 2n;
          errs.push(Math.abs(eye.track.direction.x - (HOME.x + sample(mid).p)));
          ages.push(eye.track.ageUs / 1000);
        }
      }
      const q = (a: number[], f: number) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * f))] : NaN;
      const speed = motion.name === "sine181" ? 181 : Number(motion.name.slice(3));
      const ok = recs.filter((r) => r.status === "Ok").length;
      const statuses: Record<string, number> = {};
      for (const r of recs) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      const kinds: Record<string, number> = {};
      for (const f of fs) { const k = `${f.kind}/${f.detail}`; kinds[k] = (kinds[k] ?? 0) + 1; }
      rows.push(`${name.padEnd(16)} err med ${q(errs, 0.5).toFixed(2)} p95 ${q(errs, 0.95).toFixed(2)} V (lag-equiv p95 ${(q(errs, 0.95) / speed * 1000).toFixed(1)} ms) age med ${q(ages, 0.5).toFixed(1)} p95 ${q(ages, 0.95).toFixed(1)} ms | refusals ${refusals} atCall ${refusedAtCall} underruns ${underruns} records ${recs.length} ok ${ok} ${JSON.stringify(statuses)} ${JSON.stringify(kinds)} replans ${pEnd.replans - r0} late ${pEnd.lateRetries - l0} planMax ${planMax} lead ${leadMax}`);
      if (refusedAtCall || !ok) failures++;
      planFaults += refusals;
      lost += underruns;
      if (motion === sine) sinePointing = Math.max(sinePointing, q(errs, 0.95));
    }
  for (const eye of ["L", "R"] as const) m.follow(eye, { volts: HOME });
  await sleep(300);
  poll = false; await watch;
  for (const r of rows) console.log(r);
  console.log("worst mirror", (worst / D).toFixed(1), "V, command", (worstCmd / D).toFixed(1), "V");
  console.log("plan faults", planFaults, "underruns", lost);
  assert.ok(worst <= RANGE_D && worstCmd <= RANGE_D, "within the range");
  assert.equal(failures, 0, "scans drawn; every tour accepted and flying");
  // A track too fast to follow lags; none of these is refused.
  assert.equal(planFaults, 0, "plan faults");
  // Residual: a planner thread held off the CPU for longer than its lead,
  // on a host loaded by other work, may still run a queue dry once.
  assert.ok(lost <= 2, `underruns ${lost}`);
  // The sine target, which its samples' velocity predicts: within 150 ms of
  // its peak speed.
  assert.ok(sinePointing <= 181 * 0.15, `sine pointing p95 ${sinePointing.toFixed(1)} V`);
  m.close();
} finally {
  device.close();
  await sim.quit();
}
