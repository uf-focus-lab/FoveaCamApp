// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// After the output was off, an eye stands until a command names it: in each app that steers, and through what an app sends by itself.
import { apart, open, sleep } from "../lib.mjs";

const STILL_V = 0.05, STRIP = { x: 840, y: 575 };
const L = [0, 1], R = [2, 3], of = (volts, eye) => eye.map((i) => volts[i]);
const shown = (volts) => volts.map((v) => +v.toFixed(2)).join(", ");
const APPS = {
  "manual-control": [(app) => app.command("steer", { mode: "pixel", value: STRIP }), (app, eye, volt) => app.command("splitEye", { side: eye.toLowerCase(), volt })],
  "split-tracking": [(app) => Promise.all(["L", "R"].map((eye) => app.command("steerEye", { eye, volt: { x: 20, y: 12 } }))), (app, eye, volt) => app.command("steerEye", { eye, volt })],
  "mirror-link": [(app) => app.command("steer", STRIP), (app, side, pos) => app.command("steerEye", { side, pos })],
};

export default async function ({ row }) {
  const halt = async (app) => { await app.output(false); await sleep(500); await app.output(true); await sleep(500); return app.volts(); };
  for (const [id, [steer, one]] of Object.entries(APPS)) {
    const app = await open(id);
    await app.output(true);
    for (const [first, second, moves, stands] of [["L", "R", L, R], ["R", "L", R, L]]) {
      await steer(app);
      await sleep(1000);
      const rest = await halt(app), volt = (eye) => ({ x: of(rest, eye)[0] + 20, y: of(rest, eye)[1] + 8 });
      const idle = await app.moved(rest, () => sleep(1000));
      let other = 0;
      await app.moved(rest, async () => {
        await one(app, first, volt(moves));
        for (let k = 0; k < 40; k++) { other = Math.max(other, apart(of(await app.volts(), stands), of(rest, stands))); await sleep(20); }
      });
      const named = await app.volts();
      row(`${id}: after a halt nothing moves by itself, and ${first} alone moves when named`, idle < STILL_V && other < STILL_V && Math.abs(of(named, moves)[0] - of(rest, moves)[0]) > 15, { rest: shown(rest), after: shown(named), idleV: idle, otherV: +other.toFixed(3) });
      await one(app, second, volt(stands));
      await sleep(800);
      const both = await app.volts();
      row(`${id}: ${second} moves once it is named too`, Math.abs(of(both, stands)[0] - of(rest, stands)[0]) > 15, shown(both));
    }
  }
  const scope = await open("disparity-scope");
  await scope.patch({ "tuning.timeout": 0 });
  await scope.output(true);
  await scope.patch({ target: STRIP });
  await scope.until("telemetry.vergence_lock", (lock) => lock === "locked", 6000);
  const rest = await halt(scope), idle = await scope.moved(rest, () => sleep(3000)); // its pairs go on, and each one sends
  row("disparity-scope: the loop's own aim after a halt wakes nothing", idle < STILL_V, { rest: shown(rest), movedV: idle, status: (await scope.telemetry()).status });
  for (const phase of ["down", "up"]) await scope.command("pointer", { p: { x: 600, y: 480 }, buttons: phase === "up" ? 0 : 1, phase });
  await sleep(1000);
  const steered = await scope.volts();
  row("disparity-scope: a click wakes both", apart(of(steered, L), of(rest, L)) > 1 && apart(of(steered, R), of(rest, R)) > 1, shown(steered));
}
