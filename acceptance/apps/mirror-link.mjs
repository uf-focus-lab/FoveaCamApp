// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// MirrorLink scans, follows amplitude and frequency edits, and records what flew.
import { join } from "node:path";
import { open, recorded, recording, seconds, sleep } from "../lib.mjs";

export default async function ({ row, profile, eye }) {
  const app = await open("mirror-link");
  await app.output(true);
  const own = (await app.snapshot()).state.scan_profiles;
  const scan = (settings) => app.patch({ scan_profiles: Object.fromEntries(["L", "R"].map((side) => [side, { ...own[side], scan_mode: "ellipse", scan_hz: 50, scan_amp: 1, ...settings }])) });
  /** What the exposures and the motion stream counted while `work` ran. */
  const during = async (work) => {
    const counts = async () => { const { underruns, faults, unrecorded } = await app.motion(); return { ...(await app.telemetry()).perf.motion.exposures, underruns, faults, unrecorded }; };
    const before = await counts();
    await work();
    const after = await counts(), delta = Object.fromEntries(Object.entries(after).map(([name, n]) => [name, n - (before[name] ?? 0)]));
    const { ok, ...rest } = delta;
    return { delta, flown: ok, clean: Object.values(rest).every((n) => n === 0) };
  };
  await scan({});
  row("scan starts", await app.command("startScan") === true && await app.until("telemetry.perf.motion.exposures.ok", (n) => n > 0) !== null);
  await sleep(2000);
  const steady = await during(() => sleep(10_000));
  row("10 s of scan, every exposure in place", steady.clean && steady.flown > 400, steady.delta);
  await eye("mirror-link", "mirror-link-scan");
  const drag = await during(async () => {
    const t0 = performance.now();
    await seconds(6, () => { const u = ((performance.now() - t0) / 1500) % 2; return scan({ scan_amp: +(1 - 0.4 * (u < 1 ? u : 2 - u)).toFixed(3) }); });
    await scan({});
    await sleep(3000);
  });
  row("6 s amplitude drag, no fault", drag.delta.faults === 0 && drag.delta.underruns === 0 && drag.flown > 300, drag.delta);
  const hertz = await during(async () => { for (const scan_hz of [45, 40, 45, 50]) { await scan({ scan_hz }); await sleep(2000); } });
  row("frequency 50, 40, 50 Hz, no fault", hertz.delta.faults === 0 && hertz.delta.underruns === 0 && hertz.flown > 250, hertz.delta);

  const file = join(profile, "in-force.fcap");
  await app.command("startRecording", { path: file });
  for (const scan_amp of [0.7, 1]) { await sleep(2000); await scan({ scan_amp }); }
  await sleep(2000);
  await app.command("stopRecording");
  const { kept } = await recording(file, (message) => "inForce" in message), flew = kept.filter(({ eye: side, inForce }) => side === "L" && inForce !== null).map(({ inForce }) => inForce);
  row("the recording says which settings were in force", new Set(flew).size >= 3 && kept.some(({ inForce }) => inForce === null), `left eye revisions ${flew.join(", ")}`);
  const raw = await recorded(app, join(profile, "scan.fcap"), 10);
  row("records 10 s of scan, nothing dropped", raw.ok, raw.detail);
  await app.command("stopScan");
  await app.patch({ scan_profiles: own });
}
