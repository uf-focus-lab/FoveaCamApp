// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Where an idle eye is aimed and how far short it stands, as a recording is told it.

import { expect, it } from "vitest";
import type { MotionSession } from "@orchestrator/motion-session";
import type { Eye } from "@lib/eyes";
import { createIdleRecord } from "@modules/mirror-link/idle-record";

const BOTH = ["L", "R"] as const, zero = { x: 0, y: 0 }, edge = { x: 5, y: 0 };
const AIM = { L: { x: .1, y: 0 }, R: { x: .2, y: 0 } }, TRACKED = { L: null, R: null };

function make() {
  const is = { short: { L: zero, R: zero }, moving: BOTH as readonly Eye[], held: true };
  const lease = { get shortfall() { return is.short; }, moving: (eye: Eye) => is.moving.filter(one => one === eye) };
  const idle = createIdleRecord(() => is.held ? { lease } as unknown as MotionSession : null);
  const told: unknown[] = [];
  const end = idle.follow(({ shortfall: { L, R } }) => told.push([L, R]));
  return { is, idle, end, told: () => told.splice(0) };
}

it("says none before an aim, zero for an eye that reaches its own, and each change once", () => {
  const { is, idle, told, end } = make();
  expect(told()).toEqual([[null, null]]);
  idle.send(AIM, () => { idle.changed(); return true; });
  idle.send(AIM, () => true);
  expect(told()).toEqual([[zero, zero]]);
  is.short = { L: edge, R: zero };
  idle.changed();
  expect(told()).toEqual([[edge, zero]]);
  end();
  idle.left();
  expect(told()).toEqual([]);
});

it("says none for an eye that a track, a scan or a halt took, or without the mirrors", () => {
  const { is, idle, told } = make(), aim = () => { idle.send(AIM, () => true); told(); };
  aim();
  idle.send({ R: null }, () => true);
  expect(told()).toEqual([[zero, null]]);
  aim();
  idle.left(["L"]);
  expect(told()).toEqual([[null, zero]]);
  aim();
  is.moving = ["L"];
  idle.changed();
  expect(told()).toEqual([[zero, null]]);
  is.held = false;
  idle.changed();
  expect(told()).toEqual([[null, null]]);
});

it("keeps the last aim when the next one is refused", () => {
  const { idle, told } = make();
  idle.send(AIM, () => true);
  idle.send(TRACKED, () => false);
  expect(told()).toEqual([[null, null], [zero, zero]]);
});

it("says each eye's aim beside it, and an aim that moved though both eyes reach it", () => {
  const { idle } = make(), told: unknown[] = [];
  idle.follow(({ aim }) => told.push(aim));
  idle.send(AIM, () => true);
  idle.send({ ...AIM, L: edge }, () => true);
  idle.left(["R"]);
  expect(told).toEqual([{ L: null, R: null }, AIM, { ...AIM, L: edge }, { L: edge, R: null }]);
});

it("says an eye a scan takes from past its edge has no aim, never that it reached it; a refused scan leaves it", async () => {
  const { is, idle, told } = make(), start = (refusal: object | null) => idle.scan("L", async () => {
    if (!refusal) is.short = { L: zero, R: zero };
    idle.changed();
    return { refusal };
  });
  is.short = { L: edge, R: zero };
  idle.send(AIM, () => true);
  told();
  await start({});
  expect(told()).toEqual([]);
  await start(null);
  expect(told()).toEqual([[null, zero]]);
});
