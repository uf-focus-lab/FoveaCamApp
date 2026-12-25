// A coded strip visit on a noisy 60 Hz track, on the simulated rig (lifted):
// no exposure is cut short by a track sample, each is drawn on one sample,
// and one that were cut short would say so in `residualRad`.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type ExposureEye, type MirrorRecord, type MotionFault, type Visit, open } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "./support/motion-controller-records.ts";
import { Sim, sleep, waitUntil, withTimeout } from "./support/sim.ts";

const binary = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
const D = 163.8375;
const bounds = (value: number, spread: number) => ({ value, min: value * (1 - spread), max: value * (1 + spread) });
const axis = (hz: number, q: number) => ({ resonanceHz: bounds(hz, 0.02), q: bounds(q, 0.25), gainRadPerVolt: bounds(1 / 1100, 0.1), delayUs: { value: 25, min: 0, max: 200 }, tiltLimitRad: 0.2 });
const recordOf = (x: [number, number], y: [number, number]): MirrorRecord => ({ x: axis(...x), y: axis(...y), filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 }, voltageLimit: 170, slewVoltsPerMs: 8 });
const records: [MirrorRecord, MirrorRecord] = [recordOf([319.64, 29.65], [317.71, 27.85]), recordOf([328.67, 28.69], [327.34, 27.79])];
const CODE_US = 20_000;
// Identity eye models: angles are volts on both eyes.
const AIM = { x: -22, y: 14 }, STRIP_V = 48, NOISE_V = 0.02;
const CUT_D = 10;
const SECONDS = Number(process.env.SECONDS ?? 15);

let seed = 11;
const noise = () => (seed = (seed * 1103515245 + 12345) >>> 0, ((seed >>> 8) / (1 << 23) - 1) * NOISE_V);

/** The mirror's largest departure, d, from the line through the middle of its exposure. */
function offOwnLine(e: ExposureEye): number {
  const t0 = Number(e.riseUs), t1 = Number(e.fallUs);
  const y = e.mirror.map((p) => [Number(p.tUs), p.y] as const).filter(([t]) => t >= t0 && t <= t1);
  const [ta, ya] = y.find(([t]) => t > t0 + 3000)!, [tb, yb] = y.find(([t]) => t > t0 + 14_000)!;
  return Math.max(...y.map(([t, v]) => Math.abs(v - ya - (yb - ya) * (t - ta) / (tb - ta))));
}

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
  const granted = await device.enable({ profile: "lifted" });
  for (const eye of ["L", "R"] as const) await sim.ctl(`strobe ${eye} 30 ${CODE_US - 20} 5`);
  const m = open(device);
  const exposures: ExposureRecord[] = [];
  const faults: MotionFault[] = [];
  m.onExposure((r) => exposures.push(r));
  m.onFault((f) => faults.push(f));
  m.setProfile(granted.profile);
  m.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records }, limits: { rangeD: Math.floor(120 * D) }, id: "strip" });
  m.setReadout({ L: 9000, R: 9000 });
  for (const eye of ["L", "R"] as const) m.follow(eye, { volts: AIM });
  await waitUntil(() => m.probe().lanes.every((l) => l.state === "streaming"), 3000, "streaming");
  const send = () => m.setTrack(10, {
    direction: { x: AIM.x + noise(), y: AIM.y + noise() }, velocity: { x: 20 * noise(), y: 20 * noise() },
    atNs: steadyNowNs() - 20_000_000n, maxAgeUs: 150_000,
  });
  send();
  await m.visits([{
    id: 1, eye: "both", cameras: ["L", "R"], target: { track: 10 },
    shape: { kind: "raster", rows: 1, rowUs: CODE_US, blankUs: 0, flybackUs: 8000, ampXRad: STRIP_V, ampYRad: 0, axisRad: Math.PI / 2 },
    settleUs: 0, dwellUs: CODE_US, pulseUs: CODE_US, codePeriodUs: CODE_US, codeAnchorNs: steadyNowNs(),
  } as Visit], { repeat: true });
  const f0 = faults.length;
  for (const until = Date.now() + SECONDS * 1000; Date.now() < until;) { send(); await sleep(16); }

  const ok = exposures.slice(5).filter((r) => r.status === "Ok");
  let cut = 0, hidden = 0, shared = 0, worst = 0, frames = 0;
  for (const side of ["left", "right"] as const)
    for (const r of ok) {
      const e = r[side]!;
      frames++;
      const off = offOwnLine(e);
      worst = Math.max(worst, off);
      if (off > CUT_D) { cut++; if (!(e.residualRad! * D > off / 2)) hidden++; }
      if (e.trackUpdates.length !== 1) shared++;
    }
  console.log(`${ok.length} exposures of ${exposures.length}, ${frames} eye frames | cut short ${cut} (mirror at worst ${worst.toFixed(1)} d off its line), of these not in the residual ${hidden} | drawn on other than one sample ${shared} | faults ${faults.length - f0} underruns ${m.probe().underruns}`);
  assert.ok(frames > SECONDS * 30, "the tour flies");
  assert.equal(hidden, 0, "a frame cut short shows in its residual");
  assert.equal(cut, 0, "no frame cut short");
  assert.equal(shared, 0, "each frame drawn on one sample");
  m.close();
} finally {
  device.close();
  await sim.quit();
}
