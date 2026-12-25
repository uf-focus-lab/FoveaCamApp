// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rate this window's display can show frames at.
// spec: docs/spec/orchestration/core-streams.md#demand

import { onScopeDispose, readonly, shallowRef, type Ref } from "vue";

const INTERVALS = 12, GIVE_UP_MS = 500, REMEASURE_MS = 5000;
/** No display is slower: a lower reading is a busy window. */
const FLOOR_HZ = 60;
/** A hidden window gets no animation frames to measure by. */
const UNMEASURED_HZ = 120;

/** A busy window only ever stretches intervals, so the shorter ones tell. */
export function rateOf(frameTimesMs: readonly number[]): number | undefined {
  const intervals = frameTimesMs.slice(1).map((at, i) => at - frameTimesMs[i]!).sort((a, b) => a - b);
  const short = intervals[intervals.length >> 2];
  return short && short > 0 ? Math.max(FLOOR_HZ, Math.round(1000 / short)) : undefined;
}

function measure(): Promise<number | undefined> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "undefined") return resolve(undefined);
    const times: number[] = [];
    let over = false;
    const finish = () => {
      over = true;
      clearTimeout(giveUp);
      resolve(times.length > INTERVALS ? rateOf(times) : undefined);
    };
    const giveUp = setTimeout(finish, GIVE_UP_MS);
    const tick = (at: number) => {
      if (over) return;
      times.push(at);
      if (times.length > INTERVALS) finish();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

const rate = shallowRef<number>();
let users = 0;
let running = false;

async function follow(): Promise<void> {
  if (running) return;
  running = true;
  while (users > 0) {
    rate.value = (await measure()) ?? rate.value ?? UNMEASURED_HZ;
    await new Promise((resolve) => setTimeout(resolve, REMEASURE_MS));
  }
  running = false;
}

/** Undefined until measured; measured again while in use, so it follows the
 *  window to another display and forgets a busy start. */
export function useDisplayRate(): Readonly<Ref<number | undefined>> {
  users++;
  onScopeDispose(() => void users--);
  void follow();
  return readonly(rate);
}
