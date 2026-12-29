// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// When the end of a target drag engages the vergence loop, and when it comes too late.

import { expect, it } from "vitest";
import { createDragRelease } from "@modules/mirror-link/drag-release";

/** A queue whose turns are given by hand. */
function make() {
  const engaged: number[] = [], waiting: (() => Promise<void>)[] = [], is = { idle: true };
  const drag = createDragRelease({
    idle: () => is.idle,
    engage: target => { engaged.push(target); return true; },
    queue: op => new Promise<void>(done => void waiting.push(async () => { await op(); done(); })),
  });
  const turns = async () => { while (waiting.length) await waiting.shift()!(); };
  return { drag, engaged, waiting, is, turns };
}

it("engages in its turn; the next release without a new target names the same one", async () => {
  const { drag, engaged, turns } = make();
  const first = drag.release();
  expect(engaged).toEqual([]);
  await turns();
  expect(await first).toBe(true);
  const second = drag.release();
  await turns();
  drag.supersede();
  const third = drag.release();
  await turns();
  expect([await second, await third]).toEqual([true, true]);
  expect(engaged[1]).toBe(engaged[0]);
  expect(engaged[2]).not.toBe(engaged[0]);
});

it("asks for no turn while a scan runs or starts", async () => {
  const { drag, waiting, is } = make();
  is.idle = false;
  expect(await drag.release()).toBe(false);
  expect(waiting).toEqual([]);
});

it.each([
  ["something else was asked for", ({ drag }: ReturnType<typeof make>) => drag.supersede()],
  ["a scan started or the cameras went", ({ is }: ReturnType<typeof make>) => { is.idle = false; }],
])("engages nothing when %s before its turn", async (_, comes) => {
  const made = make(), released = made.drag.release();
  comes(made);
  await made.turns();
  expect(await released).toBe(false);
  expect(made.engaged).toEqual([]);
});
