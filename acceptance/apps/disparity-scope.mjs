// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Disparity Scope locks on what it is pointed at, stays there, and does what the operator asks of it. Wide-frame pixels of the lit strip's shelf.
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

  const near = (a, b) => ["verge", "panX", "panY", "v_shift"].every((key) => Math.abs(a[key] - b[key]) < 1e-6);
  await app.patch({ "tuning.timeout": -1 });
  await app.command("reset_vergence");
  await app.command("setPid", { dof: "verge", value: 0.03 });
  await sleep(1000);
  const byHand = { verge: 0.03, panX: 0, panY: 0, v_shift: 0 }, held = await app.telemetry();
  row("a Verge by hand stays for 1 s", near(held.pids, byHand) && held.vergence_paused, held.pids);
  const pointer = (p, phase) => app.command("pointer", { p, buttons: phase === "up" ? 0 : 1, phase });
  await pointer(AWAY, "down");
  await sleep(200);
  const dragged = await app.telemetry();
  row("a drag puts both eyes on its ray, parallel", near(dragged.pids, { ...byHand, verge: 0 }) && dragged.overridden && dragged.aim.x === AWAY.x && dragged.aim.y === AWAY.y, { pids: dragged.pids, aim: dragged.aim });
  await pointer(SHELF, "move");
  await pointer(SHELF, "up");
  await sleep(200);
  const released = await app.telemetry();
  row("its release takes up the Verge again", near(released.pids, byHand) && !released.overridden, released.pids);
  const pinned = { verge: 0.02, panX: 0.005, panY: 0, v_shift: 0.002 };
  await app.command("pidOverride", { value: pinned });
  await sleep(500);
  const pins = (await app.telemetry()).pids;
  row("a pinned pose is taken", near(pins, pinned), pins);
  await app.command("pidOverride", { release: true });
  await app.output(false);
  row("says halted while the output is off", (await app.until("telemetry.fault", (fault) => fault?.kind === "halted")) !== null);
  await app.output(true);
  await app.patch({ "tuning.timeout": 2000, tracker_enabled: true });
  const found = async (type) => {
    await app.patch({ tracker_type: type });
    await pointer(SHELF, "down"); // clears what the tracker before it showed
    await pointer(SHELF, "up");
    const ms = await app.until("telemetry.tracker_bbox", Boolean), { state, telemetry } = await app.snapshot();
    row(`${type} finds the shelf`, ms !== null && state.tracker_type === type && telemetry.tracker_fault === null, `${ms} ms`);
  };
  await found("hybrid");
  await found("kcf");
  await app.patch({ tracker_enabled: false, trigger_sync: true });
  const paired = await app.until("telemetry.trigger", (trigger) => trigger?.hz > 5, 8000), { trigger, trigger_blocked } = await app.telemetry();
  row("takes triggered pairs", paired !== null, trigger ?? trigger_blocked);
  await app.patch({ trigger_sync: false });
  row("and runs free again", (await app.until("telemetry.trigger", (now) => now === null)) !== null);

  const raw = await recorded(app, join(profile, "scope.fcap"), 5);
  row("records 5 s, nothing dropped", raw.ok, raw.detail);
}
