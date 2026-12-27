// The JS side of the virtual clock: timers fire in it, and it moves only when
// JS has nothing left to do at the present instant.
import { createRequire } from "node:module";
export const world = createRequire(import.meta.url)("core").World;

const STEP_MS = 1, MIN_STEP_MS = 0.02;
const timers = new Map();
let nextId = 1, running = false;

const due = () => {
  let first;
  for (const t of timers.values()) if (!first || t.at < first.at || (t.at === first.at && t.id < first.id)) first = t;
  return first;
};
function round() {
  if (!running) return;
  setImmediate(round);
  const timer = due(), now = world.nowMs();
  if (!timer || timer.at > now) return world.step(Math.min(STEP_MS, Math.max(MIN_STEP_MS, timer ? timer.at - now : STEP_MS)));
  if (timer.every === undefined) timers.delete(timer.id);
  else timer.at = now + timer.every;
  timer.run();
}
const add = (run, ms, args, every) => {
  const id = nextId++;
  const timer = { id, at: world.nowMs() + Math.max(1, ms || 0), run: () => run(...args), every, ref: () => timer, unref: () => timer, hasRef: () => true, [Symbol.toPrimitive]: () => id };
  timers.set(id, timer);
  return timer;
};
const remove = (timer) => { if (timer) timers.delete(Number(timer)); };

globalThis.setTimeout = (run, ms, ...args) => add(run, ms, args);
globalThis.setInterval = (run, ms, ...args) => add(run, ms, args, Math.max(1, ms || 0));
globalThis.clearTimeout = globalThis.clearInterval = remove;
Date.now = () => Math.floor(world.nowMs());
performance.now = () => world.nowMs();

export const start = () => { if (!running) { running = true; setImmediate(round); } };
export const stop = () => { running = false; };
