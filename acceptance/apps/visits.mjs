// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The real build without a device: every app gets a process of its own, with its session alone. No rig.
import { live, request, start } from "../lib.mjs";

const SHARED = ["controller", "pipes", "system"];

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
    row("every app has a process of its own with one session", apps.length === 13 && new Set(ids).size === ids.length && !wrong.length, wrong.length ? wrong : `${ids[0]} to ${ids.at(-1)}`);
    row("a launch answers how the opening ended", openings["mirror-link"] === "Cameras unavailable — held by another app or not connected" && openings["manage-cameras"] === true, openings);
    const other = await request("GET", `/instances/${(await live()).at(-1).id}/sessions/${apps[0].session}`).catch(({ message }) => message);
    row("another app's session is refused by name", /409.*not_this_app/.test(other), other);
  } finally { await end(); }
}
