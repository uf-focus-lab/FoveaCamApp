// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What MirrorLink must keep doing while its scan is rebuilt: refusals, drag release, centring, the halt, and what it leaves on the cameras.
import { apart, open, sleep } from "../lib.mjs";

const STRIP = { x: 840, y: 575 }, STEP_V = 0.5, SCAN_GAIN = 12;

export default async function ({ row }) {
  /** What Manage Cameras reads back from each camera, and the frames each delivers in 2 s. */
  const cameras = async () => {
    const app = await open("manage-cameras", { chooses: true });
    await app.command("refresh");
    await app.until("telemetry.views", (views) => Object.keys(views).length >= 3, 8000);
    await sleep(1500);
    const counts = async () => Object.fromEntries(Object.entries((await app.command("perfSnapshot", undefined, "system")).workloads).filter(([node]) => /^camera\/[^/]+\/convert$/.test(node)).map(([node, { inputs }]) => [node.split("/")[1], inputs?.frame?.count ?? 0]));
    const from = await counts();
    await sleep(2000);
    const to = await counts(), { views } = await app.telemetry();
    return Object.fromEntries(Object.entries(views).map(([serial, { role, gain, gain_auto, exposure, frame_rate }]) => [serial, { role, set: { gain, gain_auto, exposure, frame_rate }, frames: (to[serial] ?? 0) - (from[serial] ?? 0) }]));
  };
  const own = await cameras();

  const app = await open("mirror-link"), { scan_profiles, auto_vergence_timeout_s } = (await app.snapshot()).state;
  await app.output(true);
  const scan = (settings) => app.patch({ scan_profiles: Object.fromEntries(["L", "R"].map((side) => [side, { ...scan_profiles[side], scan_mode: "ellipse", scan_hz: 50, scan_amp: 1, ...settings }])) });
  const exposed = async () => (await app.telemetry()).perf.motion.exposures.ok;
  const refused = (path = "telemetry.scan_refused", test = (now) => now.L && now.R) => app.until(path, test, 3000);
  const go = async () => { if (await app.command("startScan") !== true) throw new Error(`the scan did not start: ${JSON.stringify((await app.telemetry()).scan_blocked)}`); };

  await scan({});
  await go();
  for (const [when, wait] of [["early", 0], ["late", 2000]]) {
    await scan({ scan_amp: 60 });
    const red = await refused();
    await sleep(wait);
    await scan({ scan_amp: 0.8 });
    const clear = await refused("telemetry.scan_refused", (now) => !now.L && !now.R), from = await exposed();
    await sleep(2000);
    const { perf, scan: flown } = await app.telemetry(), gained = perf.motion.exposures.ok - from;
    row(`an edit after a refusal, ${when}: the scan goes on and is not red`, red !== null && clear !== null && perf.motion.running && gained > 60 && Math.abs(flown.amp_deg - 0.8) < 0.01, { refusedMs: red, clearedMs: clear, exposures: gained, amplitude: flown?.amp_deg });
  }
  await scan({});
  await app.command("stopScan");

  for (let k = 0; k <= 20; k++) { await app.command("steer", { x: STRIP.x - 200 + 10 * k, y: STRIP.y }); await sleep(16); }
  const engaged = await app.command("finishSteer"), ran = await app.until("state.auto_vergence", (on) => !on, auto_vergence_timeout_s * 1000 + 3000);
  row("a drag's release verges, and that ends at its deadline", engaged === true && ran !== null && Math.abs(ran - auto_vergence_timeout_s * 1000) < 500, { engaged, ranMs: ran, deadlineS: auto_vergence_timeout_s });
  await sleep(300);

  await app.command("startVergence");
  const tracked = await app.until("telemetry.vergence_status", (status) => status === "tracking", 8000);
  await app.command("stopVergence");
  await sleep(500);
  const stood = await app.volts();
  await go();
  await sleep(1500);
  const centre = await app.volts(), { scan_center_px, target } = await app.telemetry();
  const jumped = await app.moved(centre, async () => { await app.command("stopScan"); await sleep(1000); });
  row("a scan after vergence starts on its centre, and Stop leaves the pose", tracked !== null && apart(stood, centre) < STEP_V && jumped < STEP_V, { trackedMs: tracked, startV: +apart(stood, centre).toFixed(3), stopV: jumped, scan_center_px, target });

  await go();
  await sleep(1000);
  await app.output(false);
  const halted = await app.until("telemetry.perf.motion.running", (running) => !running, 3000);
  await sleep(500);
  await app.output(true);
  const from = await exposed();
  await sleep(3000);
  const now = await app.telemetry(), more = now.perf.motion.exposures.ok - from;
  row("output off, then on, restarts no scan by itself", halted !== null && !now.perf.motion.running && now.scan === null && more === 0, { haltedMs: halted, exposures: more, blocked: now.scan_blocked });

  for (const side of ["L", "R"]) await app.command("patchDisplayProfile", { side, patch: { scan_gains: { ellipse: SCAN_GAIN } } });
  await go();
  await sleep(2000);
  const left = await cameras(); // closes MirrorLink while it scans
  const same = Object.entries(own).every(([serial, { set }]) => JSON.stringify(left[serial]?.set) === JSON.stringify(set));
  row("closed while it scans, the cameras run free with their own gain", Object.keys(own).length >= 3 && same && Object.values(left).every(({ frames }) => frames > 20), { scanGain: SCAN_GAIN, before: own, after: left });

  const again = await open("mirror-link");
  await again.patch({ scan_profiles });
}
