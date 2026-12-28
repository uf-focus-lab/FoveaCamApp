// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Disparity Scope locks on what it is pointed at, and stays there. Wide-frame pixels of the lit strip's shelf.
import { join } from "node:path";
import { open, recorded, seconds, sleep } from "../lib.mjs";

const AWAY = { x: 420, y: 300 }, SHELF = { x: 840, y: 575 };

export default async function ({ row, profile, eye }) {
  const app = await open("disparity-scope");
  for (const lap of [1, 2, 3]) {
    await app.output(false);
    await sleep(400);
    await app.patch({ target: AWAY });
    await app.output(true);
    await sleep(1500);
    await app.patch({ target: SHELF });
    const ms = await app.until("telemetry.vergence_lock", (lock) => lock === "locked", 6000);
    row(`locks, lap ${lap}`, ms !== null && ms < 4000, `${ms} ms`);
  }
  await sleep(1000);
  const degrees = [], states = {};
  await seconds(20, async () => { const { vergence, vergence_lock } = await app.telemetry(); degrees.push((vergence * 180) / Math.PI); states[vergence_lock] = (states[vergence_lock] ?? 0) + 1; });
  const spread = Math.max(...degrees) - Math.min(...degrees);
  row("the verge stays for 20 s", spread < 0.15, `${Math.min(...degrees).toFixed(3)} to ${Math.max(...degrees).toFixed(3)} deg ${JSON.stringify(states)}`);
  await eye("disparity-scope", "disparity-scope-locked");
  const raw = await recorded(app, join(profile, "scope.fcap"), 5);
  row("records 5 s, nothing dropped", raw.ok, raw.detail);
}
