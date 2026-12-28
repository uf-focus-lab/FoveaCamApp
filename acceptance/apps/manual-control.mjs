// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Manual Control steers both mirrors, captures and saves pictures, triggers the foveas, and records.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { open, recorded, sleep, steeredEarly } from "../lib.mjs";

export default async function ({ row, profile, eye }) {
  const early = await steeredEarly("manual-control", "steer", { mode: "pixel", value: { x: 840, y: 575 } });
  row("output off and on right after the opening: a steer moves both eyes", Math.abs(early[0]) > 1 && Math.abs(early[2]) > 1, early.map((v) => v.toFixed(1)).join(", "));

  const app = await open("manual-control"), volts = async () => { const { L, R } = (await app.telemetry()).volt; return [L.x, L.y, R.x, R.y]; };
  await app.output(true);
  const at = [];
  for (const value of [{ x: 600, y: 500 }, { x: 860, y: 600 }]) { await app.command("steer", { mode: "pixel", value }); await sleep(1000); at.push(await volts()); }
  row("both mirrors go where they are steered", at[0].every((v, i) => Math.abs(v - at[1][i]) > 1), at.map((pose) => pose.map((v) => +v.toFixed(1)).join(", ")).join(" V to "));
  await eye("manual-control", "manual-control-steered");
  for (const format of ["png", "tiff"]) {
    const path = join(profile, format);
    await app.command("captureShot", {});
    await app.command("saveCapture", { path, format });
    const files = readdirSync(path, { recursive: true }).filter((file) => file.includes(`.${format}`)).map((file) => statSync(join(path, file)).size);
    row(`a capture is saved as ${format}`, files.length >= 3 && files.every((size) => size > 10_000), `${files.length} files`);
  }
  const raw = await recorded(app, join(profile, "manual.fcap"), 5);
  row("records 5 s, nothing dropped", raw.ok, raw.detail);
  await app.output(false);
  row("the output goes off", await app.until("telemetry.enabled", (on) => on === false, 2000, "controller") !== null);
}
