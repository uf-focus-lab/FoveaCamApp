// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The JavaScript side of the virtual clock: timers fire in it, and it moves
// only once JavaScript has nothing left to do at the present instant: no timer
// due, no file being read or written. A socket or a child process it does not
// wait for.
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
export const world = require("core").Testing.World;

const STEP_MS = 1, MIN_STEP_MS = 0.02, SPINNING = 200_000;
const timers = new Map();
let nextId = 1, running = false, reads = 0;
const nowMs = () => Number(require("core").steadyNowNs()) / 1e6;

const isBusy = (resource) => resource.startsWith("FSReq") || resource === "WorkerThreadsRequest";

function round() {
  if (!running) return;
  setImmediate(round);
  reads = 0;
  world.turn();
  if (process.getActiveResourcesInfo().some(isBusy)) return;
  let timer;
  for (const t of timers.values()) if (!timer || t.at < timer.at || (t.at === timer.at && t.id < timer.id)) timer = t;
  const left = timer ? timer.at - nowMs() : STEP_MS;
  if (left > 0) return world.burn(Math.min(STEP_MS, Math.max(MIN_STEP_MS, left)));
  if (timer.every === undefined) timers.delete(timer.id);
  else timer.at = nowMs() + timer.every;
  timer.run();
}
const add = (run, ms, args, every) => {
  const id = nextId++;
  const timer = { id, at: nowMs() + Math.max(1, ms || 0), run: () => run(...args), every, ref: () => timer, unref: () => timer, hasRef: () => true, [Symbol.toPrimitive]: () => id };
  timers.set(id, timer);
  return timer;
};
const read = () => {
  if (++reads > SPINNING) throw new Error("JavaScript waits for a clock that stands still while it runs: use block(ms) of support/sim.ts");
  return nowMs();
};

/** From now on this process's timers and clocks are the world's. */
export function start() {
  if (running) return;
  running = true;
  globalThis.setTimeout = (run, ms, ...args) => add(run, ms, args);
  globalThis.setInterval = (run, ms, ...args) => add(run, ms, args, Math.max(1, ms || 0));
  globalThis.clearTimeout = globalThis.clearInterval = (timer) => { if (timer) timers.delete(Number(timer)); };
  Date.now = () => Math.floor(read());
  performance.now = read;
  process.hrtime.bigint = () => BigInt(Math.round(read() * 1e6));
  require("node:timers/promises").setTimeout = (ms, value) => new Promise((done) => add(done, ms, [value]));
  syncBuiltinESMExports();
  setImmediate(round);
}
export const stop = () => { running = false; };
