// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// MirrorLink's views and decoders through every pattern, with and without Rectify, Snake lock on: pictures to look at, and a scan that goes on.
import { open, sleep } from "../lib.mjs";

const MODES = ["ellipse", "zigzag", "sawtooth"];

export default async function ({ row, eye }) {
  const app = await open("mirror-link"), { scan_profiles, snake_lock, display_profiles } = (await app.snapshot()).state;
  await app.output(true);
  await app.command("steer", { x: 840, y: 575 });
  await app.patch({ snake_lock: { L: true, R: true } });
  /** Frames each camera and each view's node took in. */
  const flowing = async () => Object.fromEntries(Object.entries((await app.command("perfSnapshot", undefined, "system")).workloads)
    .filter(([node]) => /^camera\/[^/]+\/(?!raw)/.test(node)).map(([node, { inputs }]) => [node, Object.values(inputs ?? {}).reduce((sum, { count }) => sum + (count ?? 0), 0)]));
  const look = async (what, name) => {
    await sleep(2500);
    const from = await flowing(), before = (await app.telemetry()).perf.motion.exposures.ok;
    await sleep(1500);
    const to = await flowing(), { telemetry, status } = await app.snapshot(), { perf, scan_refused, scan_blocked } = telemetry;
    const stopped = Object.keys(to).filter((node) => node in from && to[node] === from[node]), exposures = perf.motion.exposures.ok - before;
    await eye("mirror-link", `mirror-link-${name}`);
    const flown = !scan_refused.L && !scan_refused.R && !scan_blocked;
    row(what, perf.motion.running && exposures > 10 && flown && !stopped.length && !status?.error, { exposures, picture: `mirror-link-${name}.jpg`, ...(stopped.length && { stopped }), ...(!flown && { scan_refused, scan_blocked }) });
  };
  const pattern = (scan_mode) => app.patch({ scan_profiles: Object.fromEntries(["L", "R"].map((side) => [side, { ...scan_profiles[side], scan_mode, scan_hz: scan_mode === "zigzag" ? scan_profiles[side].scan_hz : 50 }])) });
  try {
    await pattern(MODES[0]);
    if (await app.command("startScan") !== true) throw new Error(`the scan did not start: ${JSON.stringify((await app.telemetry()).scan_blocked)}`);
    for (const on of [true, false]) {
      await app.patch({ "display_profiles.L.rectify": on, "display_profiles.R.rectify": on });
      for (const mode of MODES) {
        await pattern(mode);
        if (!(await app.telemetry()).perf.motion.running) await app.command("startScan");
        await look(`${mode}, Rectify ${on ? "on" : "off"}: every view's frames go on`, `${mode}-${on ? "rectified" : "raw"}`);
      }
    }
  } finally {
    await app.command("stopScan");
    await app.patch({ scan_profiles, snake_lock, display_profiles });
  }
}
