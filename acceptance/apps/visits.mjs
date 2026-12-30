// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The real build without a device: every app gets a process of its own, with its session alone. No rig.
import { live, main, request, sleep, start } from "../lib.mjs";

const SHARED = ["cameras", "controller", "pipes", "system"];

export default async function ({ row, out }) {
  const { end } = await start(out, { rig: false });
  try {
    const apps = (await request("GET", "/apps")).filter(({ session }) => session), ids = [], wrong = [], openings = {};
    for (const { id, session } of apps) {
      const { instance, ready, reason } = await request("POST", `/apps/${id}/launch`, {});
      const sessions = (await request("GET", `/instances/${instance}/sessions`)).map(({ name }) => name);
      ids.push(instance);
      openings[id] = ready || reason;
      if (sessions.sort().join() !== [...SHARED, session].sort().join()) wrong.push({ id, sessions });
    }
    row("every app has a process of its own with one session", apps.length === 12 && new Set(ids).size === ids.length && !wrong.length, wrong.length ? wrong : `${ids[0]} to ${ids.at(-1)}`);
    row("a launch answers how the opening ended", openings["mirror-link"] === "Cameras unavailable — held by another app or not connected" && openings["manage-cameras"] === true, openings);
    const waits = (await main("return api.instanceExits()")).recent.filter(({ instance }) => instance !== ids.at(-1)).map(({ ms }) => ms).sort((a, b) => a - b);
    row("a switch's window waits for the app before it to end", waits.length === 11 && waits.at(-1) < 2000, { ms: waits });

    const [{ id, appId }] = await live(), gone = async () => !(await live()).some((other) => other.id === id);
    const page = (file, act) => main(`const { BrowserWindow } = await import("electron");
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("${file}")).webContents.${act}();`);
    await page(`${appId}.html`, "reload");
    await sleep(2000);
    await main('api.manager.open("projection", { pane: "none" })');
    await sleep(2000);
    await page("projection", "forcefullyCrashRenderer");
    await sleep(2000);
    row("a reload and a crashed projection leave the visit", !await gone(), id);
    const other = await request("GET", `/instances/${(await live()).at(-1).id}/sessions/${apps[0].session}`).catch(({ message }) => message);
    row("another app's session is refused by name", /409.*not_this_app/.test(other), other);

    await page(`${appId}.html`, "forcefullyCrashRenderer");
    for (let k = 0; k < 80 && !await gone(); k++) await sleep(100);
    const exitOf = async () => (await main("return api.instanceExits()")).recent.find(({ instance }) => instance === id);
    let exit;
    for (let k = 0; k < 80 && !(exit = await exitOf()); k++) await sleep(100);
    const windows = await main("return api.manager.windows().map((w) => w.class)");
    row("a crashed app page ends its visit as a close does", exit?.outcome === "acked" && windows.includes("welcome") && !windows.includes("app"), { exit, windows });
  } finally { await end(); }
}
