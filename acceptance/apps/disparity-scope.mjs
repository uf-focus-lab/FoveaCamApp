// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Disparity Scope locks on what it is pointed at, stays there, and does what the operator asks of it. Wide-frame pixels of the lit strip's shelf.
import { join } from "node:path";
import { close, main, open, recorded, seconds, sleep } from "../lib.mjs";

const AWAY = { x: 420, y: 300 }, SHELF = { x: 840, y: 575 };

export default async function ({ row, profile, eye }) {
  let app = await open("disparity-scope");
  await app.output(false); // before the calibration has loaded
  await sleep(400);
  await app.output(true);
  await app.patch({ target: SHELF });
  const woke = await app.until("telemetry.vergence_lock", (lock) => lock === "locked", 6000), at = await app.volts();
  row("output off right after the opening, on again: a new target moves the eyes", woke !== null && Math.max(...at.map(Math.abs)) > 1, at.map((v) => v.toFixed(1)).join(", "));
  await close();

  app = await open("disparity-scope");
  await sleep(500);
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
  await app.command("reset_vergence");
  await pointer(SHELF, "down");
  await pointer(SHELF, "up");
  await sleep(200);
  const reset = (await app.telemetry()).pids;
  row("a reset forgets the Verge by hand, also after the next drag", near(reset, { ...byHand, verge: 0 }), reset);
  const pinned = { verge: 0.02, panX: 0.005, panY: 0, v_shift: 0.002 };
  await app.command("pidOverride", { value: pinned });
  await sleep(500);
  const pins = (await app.telemetry()).pids;
  row("a pinned pose is taken", near(pins, pinned), pins);
  await app.patch({ "tuning.timeout": 2000 });
  await app.command("pauseVergence", true);
  await main('const { BrowserWindow } = await import("electron"); BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("disparity-scope.html")).webContents.reload();');
  await sleep(3000);
  const after = await app.snapshot();
  row("a reloaded window keeps the pin and stays on hold", after.state.pidOverride.engaged && after.telemetry.vergence_paused && near(after.telemetry.pids, pinned), { pin: after.state.pidOverride, status: after.telemetry.status, pids: after.telemetry.pids });
  await close();
  app = await open("disparity-scope");
  const { state: { pidOverride } } = await app.snapshot();
  row("closing the app drops the pin", !pidOverride.engaged, pidOverride);
  await sleep(500);
  await app.output(true);
  await app.output(false);
  row("says halted while the output is off", (await app.until("telemetry.fault", (fault) => fault?.kind === "halted")) !== null);
  await app.output(true);
  await app.patch({ "tuning.timeout": -1 });
  await pointer(SHELF, "down");
  await pointer(SHELF, "up");
  await app.patch({ tracker_type: "hybrid", tracker_enabled: true });
  const found = async (what, type) => {
    await sleep(500); // the status follows only a found object, and a swap starts it over
    const ms = await app.until("telemetry.status", (status) => status === "auto off · following"), { state, telemetry } = await app.snapshot();
    row(what, ms !== null && state.tracker_type === type && telemetry.tracker_fault === null, telemetry.status);
  };
  await found("the tracker finds the shelf", "hybrid");
  await app.patch({ tracker_type: "kcf" });
  await found("the next tracker finds it without a click", "kcf");
  await app.patch({ "tuning.timeout": 2000, tracker_enabled: false, trigger_sync: true });
  const paired = await app.until("telemetry.trigger", (trigger) => trigger?.hz > 5, 8000), { trigger, trigger_blocked } = await app.telemetry();
  row("takes triggered pairs", paired !== null, trigger ?? trigger_blocked);
  await app.patch({ trigger_sync: false });
  row("and runs free again", (await app.until("telemetry.trigger", (now) => now === null)) !== null);

  const raw = await recorded(app, join(profile, "scope.fcap"), 5);
  row("records 5 s, nothing dropped", raw.ok, raw.detail);
}
