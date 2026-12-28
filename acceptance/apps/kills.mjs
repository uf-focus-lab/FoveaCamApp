// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Three ends of an app whose mirrors are steered: its window closed, its process killed, the main process quit. Starts an app of its own.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exitOf, gone, live, open, page, sleep, start } from "../lib.mjs";

const steps = (exit) => exit && `${exit.instance} ${exit.outcome}${exit.swept === undefined ? "" : `, swept ${exit.swept}`}: ${exit.steps.map(({ step, outcome }) => `${step} ${outcome}`).join(", ") || "no step"}`;
const disarmed = (exit) => exit?.outcome === "acked" && exit.steps.some(({ step, outcome }) => step === "mirrors" && outcome === "disarmed");

export default async function ({ row, out }) {
  const { profile, quit, end } = await start(out);
  const steered = async (reopened = false) => {
    const app = await open("manual-control", { direct: reopened });
    const wasOn = (await app.telemetry("controller")).enabled;
    await app.output(true);
    await app.command("steer", { mode: "pixel", value: { x: 840, y: 575 } });
    await sleep(1000);
    if (!(await app.telemetry("controller")).enabled) throw new Error("the output did not come on");
    return { app, wasOn };
  };
  try {
    for (let lap = 1; lap <= 3; lap++) {
      const { app } = await steered();
      await page("manual-control", "w.close();");
      const ended = await gone(app.instance), exit = await exitOf(app.instance);
      row(`closed, ${lap}: acked, mirrors off`, ended && disarmed(exit), steps(exit));
    }
    for (let lap = 1; lap <= 3; lap++) {
      const { app } = await steered();
      await app.execute("process.kill(process.pid, 'SIGKILL')").catch(() => {});
      const ended = await gone(app.instance), exit = await exitOf(app.instance, { swept: true });
      row(`killed, ${lap}: named, the janitor disarms`, ended && exit?.outcome === "died" && exit.swept === true, steps(exit));
      await page("manual-control", "void w.webContents.executeJavaScript('window.foveaBridge.restartApp()', true).catch(() => {});"); // the page's Reopen button, which reloads it
      for (let k = 0; !(await live()).length && k < 200; k++) await sleep(50);
      const again = await steered(true);
      row(`killed, ${lap}: Reopen starts it again with the output off`, again.app.instance !== app.instance && !again.wasOn, again.app.instance);
    }
    const { app } = await steered(), quits = await quit();
    const { recent } = JSON.parse(readFileSync(join(profile, "crash-logs/instance-exits.json"), "utf8"));
    const exit = recent.findLast(({ instance }) => instance === app.instance);
    row("quit: acked, mirrors off", quits && disarmed(exit), steps(exit) ?? "no record of the exit");
  } finally { await end(); }
}
