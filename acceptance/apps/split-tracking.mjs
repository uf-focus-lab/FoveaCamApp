// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Split Tracking finds and holds the strip with KCF at four places, and records.
import { join } from "node:path";
import { open, recorded, sleep, steeredEarly } from "../lib.mjs";

const EYES = ["L", "R"], PLACES = [[-20, 48], [0, 64], [20, 96], [40, 128]]; // volts across the strip, tile side in px

export default async function ({ row, profile, eye }) {
  const early = await steeredEarly("split-tracking", "steerEye", { eye: "L", volt: { x: 20, y: 12 } });
  row("output off and on right after the opening: a steer of L moves L alone", Math.abs(early[0] - 20) < 0.1 && Math.abs(early[2]) < 0.1, early.map((v) => v.toFixed(1)).join(", "));

  const app = await open("split-tracking");
  await app.output(true);
  await app.patch({ tracker_type: "kcf" });
  await sleep(1500);
  for (const [x, side] of PLACES) {
    await Promise.all(EYES.map((eye) => app.command("steerEye", { eye, volt: { x, y: 12 } })));
    await app.patch({ tile: { w: side, h: side } });
    await sleep(450);
    const seen = async () => { const { servo, tracking } = await app.telemetry(); return EYES.map((eye) => ({ frames: servo[eye].used + servo[eye].skipped, tracking: tracking[eye] })); };
    const from = await seen();
    await Promise.all(EYES.map((eye) => app.command("armCenter", { eye })));
    await sleep(3000);
    const to = await seen(), frames = to.map((now, i) => now.frames - from[i].frames);
    row(`KCF holds at ${x} V, tile ${side}`, to.every(({ tracking }) => tracking) && frames.every((n) => n > 60), { frames, tracking: to.map(({ tracking }) => tracking) });
  }
  await eye("split-tracking", "split-tracking-held");
  const raw = await recorded(app, join(profile, "split.fcap"), 10);
  row("records 10 s while tracking, nothing dropped", raw.ok, raw.detail);
}
