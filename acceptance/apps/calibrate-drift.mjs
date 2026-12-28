// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Drift shows the stored drift, and its servo waits after a halt until someone says Follow. Stores nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { open, sleep } from "../lib.mjs";

export default async function ({ row, profile }) {
  const app = await open("calibrate-drift");
  const { state, telemetry } = await app.snapshot();
  const { drift_l = null, drift_r = null } = JSON.parse(readFileSync(join(profile, "store", `${state.configPath.join("/")}.json`), "utf8"));
  const same = (a, b) => (!a && !b) || (!!a && !!b && Math.hypot(a.x - b.x, a.y - b.y) < 1e-6);
  row("shows the stored drift", same(telemetry.saved.L, drift_l) && same(telemetry.saved.R, drift_r), telemetry.saved);

  const kind = (wanted) => app.until("telemetry.motion_status", (status) => (status?.kind ?? null) === wanted);
  await app.output(true);
  await app.command("follow");
  row("follows with the output on", (await kind(null)) !== null);
  await app.output(false);
  row("says halted while the output is off", (await kind("halted")) !== null);
  row("Follow is refused then", await app.command("follow").then(() => false, () => true));
  await app.output(true);
  row("waits once it is on again", (await kind("waiting")) !== null);
  await app.command("setTargetId", { role: "L", id: state.targetId.L });
  await app.command("pidOverrideR", { release: true });
  await sleep(500);
  row("a marker or a released pin does not start it", (await app.telemetry()).motion_status?.kind === "waiting");
  await app.command("follow");
  row("Follow does", (await kind(null)) !== null);
}
