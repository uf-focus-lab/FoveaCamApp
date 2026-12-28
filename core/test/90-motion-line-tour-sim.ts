// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the firmware simulator in the lifted profile with the rig's
// records: a repeating tour over five targets per eye, each visit one row of
// a ±20 V line with the fastest turns, the transfer into the row as its
// flyback. Every window opens on the row's declared sweep (on the code clock
// when asked), the mirror inside it is the line, and the tour visits about
// as often as a ring tour over the same targets. No planner fault and no
// underrun.
// virtual
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MirrorRecord, type MotionFault, type Visit, open } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./support/motion-controller-records.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
if (!existsSync(binary)) {
  console.log(`90-motion-line-tour-sim: skipped (fovea-fw-sim not built at ${binary})`);
  process.exit(0);
}

const D_PER_VOLT = 163.8375;
const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = (hz: number, q: number) => ({
  resonanceHz: bounds(hz, 0.02),
  q: bounds(q, 0.25),
  gainRadPerVolt: bounds(1 / 1100, 0.1),
  delayUs: { value: 25, min: 0, max: 200 },
  tiltLimitRad: 0.2,
});
const recordOf = (x: [number, number], y: [number, number]): MirrorRecord => ({
  x: axis(...x),
  y: axis(...y),
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 },
  voltageLimit: 170,
  slewVoltsPerMs: 8,
});
const records: [MirrorRecord, MirrorRecord] = [recordOf([319.64, 29.65], [317.71, 27.85]), recordOf([328.67, 28.69], [327.34, 27.79])];
// The rig's five emitters per eye, volts.
const TARGETS = {
  L: [-26.66, 0.44, 27.62, 54.49, 82.35].map((x) => ({ x, y: 15 })),
  R: [-58.46, -31.26, -3.59, 24.28, 51.78].map((x) => ({ x, y: 15 })),
};
const CODE_US = 12_300;
const LINE_V = 20;
const RUN_MS = 3000;

const line = { kind: "raster", rows: 1, rowUs: Math.round(CODE_US * 1.12), blankUs: 0, flybackUs: 8000, ampXRad: LINE_V, ampYRad: 0, axisRad: Math.PI / 2 } as const;
// Along x the rows run toward the outer emitters, and their turns past them.
const lineX = { ...line, axisRad: 0 } as const;
const ring = { kind: "ring", periodUs: CODE_US, ampRad: 12, ratio: 1, axisRad: Math.PI / 2 } as const;

const sim = new Sim(["--loop-us", "50", "--no-dac", "--rx-interval-us", "1000"], binary);
const device = new Device(await sim.pty());
const report: string[] = [];
try {
  await withTimeout(device.verifyVersion(), 5000, "verifyVersion");
  const serials: [number, number, number] = [201, 202, 203];
  const ids = { L: recordId("mirror-L"), R: recordId("mirror-R") };
  await commitRecord(device, mirrorRecordBytes(records[0], "L", serials[0], ids.L));
  await sleep(110);
  await commitRecord(device, mirrorRecordBytes(records[1], "R", serials[1], ids.R));
  await sleep(110);
  await commitRecord(device, bindingRecordBytes(serials, ids, recordId("binding")));
  await sleep(110);
  assert.deepEqual((await device.bind({ serials })).results, ["match", "match", "match"]);
  const granted = await device.enable({ profile: "lifted" });
  assert.equal(granted.profile, "lifted");
  for (const eye of ["L", "R"] as const) await sim.ctl(`strobe ${eye} 30 ${CODE_US - 20} 5`);

  const m = open(device);
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => faults.push(f));
  try {
    m.setProfile(granted.profile);
    m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records }, limits: { rangeD: Math.floor(120 * D_PER_VOLT) }, id: "line-tour" });
    m.setReadout({ L: 8500, R: 8500 });
    m.follow("L", { volts: TARGETS.L[2] });
    m.follow("R", { volts: TARGETS.R[2] });
    await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
    await sleep(300);

    const tour = async (label: string, shape: Visit["shape"], extra: Partial<Visit>, targets = [0, 1, 2, 3, 4]) => {
      const visits: Visit[] = [];
      for (const k of targets)
        for (const eye of ["L", "R"] as const)
          visits.push({ id: visits.length, eye, cameras: [eye], target: { volts: TARGETS[eye][k] }, shape, dwellUs: CODE_US, pulseUs: CODE_US, ...extra });
      const before = m.probe();
      const from = exposures.length;
      await m.visits(visits, { repeat: true });
      await sleep(RUN_MS);
      m.follow("L", { volts: TARGETS.L[2] });
      m.follow("R", { volts: TARGETS.R[2] });
      await sleep(300);
      const after = m.probe();
      const records = exposures.slice(from).filter((r) => r.origin === "visit");
      const ok = records.filter((r) => r.status === "Ok");
      const statuses: Record<string, number> = {};
      for (const r of records) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      return { label, records, ok, statuses, rate: ok.length / (RUN_MS / 1000), underruns: after.underruns - before.underruns };
    };

    const rings = await tour("ring", ring, {});
    // Two neighbours: each ring is entered at whatever phase the transfer
    // lands on and left where its revolution closes.
    const pair = await tour("ring, two neighbours", ring, {}, [1, 2]);
    const lines = await tour("line", line, { fastest: true, sweepToleranceD: 8 });
    const anchorNs = steadyNowNs();
    const coded = await tour("line on the code clock", line, { fastest: true, sweepToleranceD: 8, codePeriodUs: CODE_US, codeAnchorNs: anchorNs });

    const along = await tour("line along x", lineX, { fastest: true, sweepToleranceD: 8 });

    const perEye = (t: typeof pair) => {
      const opens = t.ok.filter((r) => r.left).map((r) => Number(r.triggerNs) / 1e3);
      return (opens.at(-1)! - opens[0]) / (opens.length - 1);
    };
    report.push(`ring, two neighbours: ${perEye(pair).toFixed(0)} µs per eye between windows`);
    assert(perEye(pair) < 2 * CODE_US, `two neighbouring rings: ${perEye(pair)} µs per eye apart`);
    for (const t of [rings, pair, lines, coded, along]) {
      report.push(`${t.label} ${t.rate.toFixed(1)} visits/s ${JSON.stringify(t.statuses)}, ${t.underruns} underruns`);
    }
    console.log(report.join("; "), JSON.stringify(faults.map((f) => [f.source, f.kind, f.lane, f.detail, f.value])));
    for (const t of [rings, pair, lines, coded, along]) assert.equal(t.underruns, 0, `${t.label}: underruns`);
    for (const t of [lines, coded]) {
      // Inside every window the mirror is the line: x on the target, y at a
      // constant speed.
      let worstX = 0, worstY = 0, span = Infinity;
      for (const r of t.ok) {
        const side = r.left ?? r.right!;
        const target = TARGETS[r.left ? "L" : "R"];
        const inside = side.mirror.filter((p) => p.tUs >= side.riseUs && p.tUs <= side.fallUs);
        assert(inside.length > 20, `${t.label}: mirror samples in the window: ${inside.length}`);
        const x = inside.map((p) => p.x / D_PER_VOLT);
        worstX = Math.max(worstX, Math.min(...target.map((g) => Math.max(...x.map((v) => Math.abs(v - g.x))))));
        const t0 = Number(inside[0].tUs), n = inside.length;
        const tt = inside.map((p) => Number(p.tUs) - t0), yy = inside.map((p) => p.y);
        const mt = tt.reduce((a, b) => a + b) / n, my = yy.reduce((a, b) => a + b) / n;
        let sty = 0, stt = 0;
        for (let i = 0; i < n; i++) (sty += (tt[i] - mt) * (yy[i] - my)), (stt += (tt[i] - mt) ** 2);
        const slope = sty / stt;
        for (let i = 0; i < n; i++) worstY = Math.max(worstY, Math.abs(yy[i] - my - slope * (tt[i] - mt)));
        span = Math.min(span, (Math.max(...yy) - Math.min(...yy)) / D_PER_VOLT);
      }
      report.push(`${t.label}: x off target ≤ ${(worstX * D_PER_VOLT).toFixed(1)} d, y off its line ≤ ${worstY.toFixed(1)} d, span ≥ ${span.toFixed(1)} V`);
      assert(worstX * D_PER_VOLT <= 2, `${t.label}: x off target ${worstX * D_PER_VOLT} d`);
      assert(worstY <= 4, `${t.label}: y off its line ${worstY} d`);
    }
    if (coded.ok.length) {
      const phases = coded.ok.map((r) => Number((((r.triggerNs - anchorNs) / 1000n) % BigInt(CODE_US) + BigInt(CODE_US)) % BigInt(CODE_US)));
      assert(phases.every((p) => Math.min(p, CODE_US - p) < 200), `on the code clock: ${phases}`);
    }
    assert(lines.ok.length >= 0.9 * lines.records.length, `line: ${JSON.stringify(lines.statuses)}`);
    assert(lines.rate >= 0.8 * rings.rate, `line tour ${lines.rate} vs ring tour ${rings.rate} visits/s`);
    const planner = faults.filter((f) => f.source === "planner" || f.kind === "refused" || f.kind === "underrun");
    assert.deepEqual(planner.map((f) => [f.source, f.kind, f.detail]), []);
  } finally {
    m.close();
  }
  await device.disable();
} finally {
  device.close();
  await sim.quit();
}
console.log(`90-motion-line-tour-sim: ${report.join("; ")}`);
console.log("90-motion-line-tour-sim: line visits open on their sweep at the ring tour's pace OK.");
