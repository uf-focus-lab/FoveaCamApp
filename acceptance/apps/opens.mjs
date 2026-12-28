// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every app opens on the rig, says no error, shows a picture of each camera it uses, and closes.
import { close, open, sleep } from "../lib.mjs";

const THREE = ["manual-control", "mirror-link", "multi-fovea", "disparity-scope", "split-tracking", "calibrate-extrinsic", "calibrate-distortion", "calibrate-drift", "calibrate-rig"];
/** Those that wait for a choice: what makes it, and how many cameras then run. */
const CHOICE = {
  "manage-cameras": [(app) => app.command("refresh"), 3],
  "calibrate-intrinsic": [async (app, serials) => app.command("select", { serial: serials[0] }), 1],
  "single-capture": [(app, serials) => app.patch({ serial: serials[0] }), 1, "liveview"],
  "calibrate-dynamics": [() => {}, 0], // opens its cameras at Start, which needs one LED: an eye row
};

export default async function ({ row, eye }) {
  let serials;
  for (const id of [...THREE, ...Object.keys(CHOICE)]) {
    const [choose, cameras, session] = CHOICE[id] ?? [() => {}, 3];
    const app = await open(id, { session, chooses: id in CHOICE });
    await choose(app, serials);
    let running = [];
    while (running.length < cameras && app.since() < 15_000) { running = await app.cameras(); await sleep(20); }
    const pictureMs = Math.round(app.since());
    serials ??= running;
    await sleep(1500);
    const { status } = await app.snapshot();
    await eye(id);
    const t0 = performance.now();
    await close();
    row(id, running.length === cameras && !status?.error, `live ${Math.round(app.liveMs)} ms, ${running.length} cameras in ${pictureMs} ms, closed in ${Math.round(performance.now() - t0)} ms ${status?.error ?? ""}`);
  }
}
