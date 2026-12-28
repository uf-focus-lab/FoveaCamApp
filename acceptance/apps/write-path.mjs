// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Who may move the mirrors: a refused write and a halt, one eye alone, and what Auto vergence hands back when it stops.
import { join } from "node:path";
import { apart, open, recording, request, sleep } from "../lib.mjs";

const SHOWN_LATE = 1e-3, STILL_V = 0.1, HANDOVER_V = 0.5, STRIP = { x: 840, y: 575 }, AWAY = { x: 600, y: 480 };
const shown = (volts) => volts.map((v) => +v.toFixed(2)).join(", ");

export default async function ({ row, profile }) {
  const manual = await open("manual-control");
  await manual.output(true);
  await manual.command("steer", { mode: "pixel", value: STRIP });
  await sleep(1000);
  await manual.output(false);
  await sleep(500);
  await manual.output(true);
  await sleep(500);
  const rest = await manual.volts(), { revision, state } = await manual.snapshot();
  const aim = { ...state.aim, angle: { x: 0.03, y: 0.02 } };
  const write = (body) => request("PATCH", `/instances/${manual.instance}/sessions/manual-control/state`, body).then(() => "taken", ({ message }) => /: (4\d\d) .*?"code":"(\w+)"/.exec(message)?.slice(1).join(" ") ?? message);
  const refusals = {
    "a value of the wrong type": await write({ revision, patch: { aim, verge: "near" } }),
    "an unknown key": await write({ revision, patch: { aim, nonsense: 1 } }),
    "no revision": await write({ patch: { aim } }),
  };
  await sleep(500);
  const after = await manual.volts(), kept = (await manual.snapshot()).state;
  row("a refused write after a halt moves nothing and sets nothing", Object.values(refusals).every((answer) => /^4/.test(answer)) && apart(rest, after) < STILL_V && JSON.stringify(kept) === JSON.stringify(state), { ...refusals, at: shown(after) });
  await manual.command("splitEye", { side: "l", volt: { x: rest[0] + 25, y: rest[1] + 10 } });
  await sleep(800);
  const split = await manual.volts();
  row("splitEye L after the halt moves L only", Math.abs(split[0] - rest[0]) > 20 && apart(split.slice(2), rest.slice(2)) < STILL_V, `${shown(rest)} to ${shown(split)}`);
  await manual.command("steer", { mode: "pixel", value: AWAY });
  await sleep(800);
  const both = await manual.volts();
  row("the next steer moves both", apart(both.slice(0, 2), split.slice(0, 2)) > 1 && apart(both.slice(2), split.slice(2)) > 1, shown(both));

  const app = await open("mirror-link"), own = (await app.snapshot()).state;
  await app.output(true);
  const engage = async (command) => {
    await app.command("stopVergence");
    await app.command("steer", STRIP);
    await sleep(300);
    return await app.command(command);
  };
  const tracks = async () => await app.until("telemetry.vergence_status", (status) => status === "tracking", 8000) !== null;
  /** The last pose of the running loop, and the farthest the eyes were from it in the second after `stop`. */
  const handover = async (stop) => {
    let last = await app.snapshot();
    const ended = stop();
    for (let now; (now = await app.snapshot()).state.auto_vergence; await sleep(5)) last = now;
    await ended;
    const { L, R } = last.telemetry.volt, stood = [L.x, L.y, R.x, R.y];
    const step = await app.moved(stood, () => sleep(1000)), { state } = await app.snapshot();
    return { step, from: last.telemetry.vergence_dof, to: { verge: state.verge, shift: state.shift } };
  };
  const byHand = await engage("startVergence") === true && await tracks();
  await sleep(1500);
  const hand = byHand && await handover(() => app.command("stopVergence"));
  row("Auto vergence stopped by hand: no volt step", hand && hand.step < HANDOVER_V, hand || `it never tracked: ${(await app.telemetry()).vergence_status}`);
  const timed = await engage("finishSteer") === true && await handover(() => sleep(0));
  row("Auto vergence stopped by its timeout: no volt step", timed && timed.step < HANDOVER_V, timed || "a release did not engage it");

  const running = await engage("startVergence") === true && await tracks();
  if (!running) row("Auto vergence tracks for the Verge rows", false, (await app.telemetry()).vergence_status);
  else {
    await sleep(1000);
    const reached = (await app.telemetry()).vergence_dof, verge = Math.max(reached.verge * 0.8, 0);
    const { state, telemetry } = await app.patch({ verge });
    row("a Verge patch while tracking restarts the loop there", state.auto_vergence && Math.abs(telemetry.vergence_dof.verge - verge) < 1e-6, { reached: reached.verge, patched: verge, loop: telemetry.vergence_dof.verge });
    const back = await app.until("telemetry.vergence_dof.verge", (now) => Math.abs(now - reached.verge) < Math.abs(reached.verge - verge) / 4, 6000);
    row("and it converges again", back !== null, `${back} ms`);
    await sleep(1000);
    const before = (await app.telemetry()).vergence_dof, dragged = Math.max(before.verge * 0.8, 0);
    await app.command("holdDof", true);
    for (let k = 1; k <= 30; k++) { await app.patch({ verge: before.verge + (dragged - before.verge) * k / 30 }); await sleep(16); }
    await sleep(1000);
    await app.command("holdDof", false);
    const released = (await app.telemetry()).vergence_dof;
    row("a held Verge goes on from the dragged value and leaves Shift", Math.abs(released.verge - dragged) < Math.abs(before.verge - dragged) / 2 && Math.abs(released.shift - before.shift) < 0.02, { before, dragged, released });
    await app.until("telemetry.vergence_status", (status) => status === "tracking", 6000);

    const file = join(profile, "vergence.fcap");
    await app.command("startRecording", { path: file });
    await sleep(500);
    const scans = await app.command("startScan");
    await sleep(2000);
    const flown = (await app.telemetry()).vergence_dof;
    await app.command("stopRecording");
    await app.command("stopScan");
    const { kept: settings } = await recording(file, (message) => message.set && "verge" in message.set);
    const stated = settings.at(-1)?.set;
    row("a scan's recording states the Verge it flies", scans === true && settings.length >= 2 && flown !== null && Math.abs(stated.verge - flown.verge) < SHOWN_LATE, { loop: flown, stated: stated?.verge, messages: settings.length });
  }
  await app.command("stopVergence");
  await app.patch({ verge: own.verge, shift: own.shift });
}
