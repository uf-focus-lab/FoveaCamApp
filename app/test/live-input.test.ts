// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import { frameLatest, useLocalEcho } from "@src/composables/liveInput";

let frames: Map<number, () => void>;
function runFrame() {
  const due = [...frames.values()];
  frames.clear();
  for (const fn of due) fn();
}
const page = { hidden: false };
beforeEach(() => {
  frames = new Map();
  let id = 0;
  page.hidden = false;
  vi.stubGlobal("document", page);
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => (frames.set(++id, fn), id));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("frameLatest", () => {
  it("sends the first value at once, then only the newest per frame", () => {
    const sent: number[] = [];
    const input = frameLatest<number>(v => sent.push(v));
    for (const v of [1, 2, 3, 4]) input.push(v);
    expect(sent).toEqual([1]);
    runFrame();
    expect(sent).toEqual([1, 4]);
    for (const v of [5, 6]) input.push(v);
    expect(sent).toEqual([1, 4]);
    runFrame();
    expect(sent).toEqual([1, 4, 6]);
    runFrame();
    runFrame();
    expect(sent).toEqual([1, 4, 6]);
    expect(frames.size).toBe(0);
  });

  it("flushes the last value before a release, once", () => {
    const sent: (number | null)[] = [];
    const input = frameLatest<number>(v => sent.push(v));
    input.push(1);
    input.push(2);
    input.flush();
    sent.push(null);
    runFrame();
    expect(sent).toEqual([1, 2, null]);
  });

  it("does not wait for frames in a hidden window", () => {
    const sent: number[] = [];
    const input = frameLatest<number>(v => sent.push(v));
    page.hidden = true;
    input.push(1);
    input.push(2);
    expect(sent).toEqual([1, 2]);
  });
});

describe("useLocalEcho", () => {
  function setup(settleMs = 0) {
    vi.useFakeTimers();
    const live = shallowRef(0);
    const answers: (() => void)[] = [];
    const write = vi.fn((_: number) => new Promise<void>(resolve => answers.push(resolve)));
    const scope = effectScope();
    const control = scope.run(() => useLocalEcho(() => live.value, write, { settleMs }))!;
    return { live, answers, write, control, scope };
  }

  it("shows the newest edit while an older value arrives", async () => {
    const { live, answers, control } = setup();
    control.value = 5;
    control.value = 9;
    answers[0]!();
    live.value = 5;
    await nextTick();
    await vi.runAllTimersAsync();
    expect(control.value).toBe(9);
  });

  it("shows the session's correction once the newest edit is answered", async () => {
    const { live, answers, control } = setup(100);
    control.value = 50;
    live.value = 20;
    answers[0]!();
    await vi.advanceTimersByTimeAsync(99);
    expect(control.value).toBe(50);
    await vi.advanceTimersByTimeAsync(1);
    expect(control.value).toBe(20);
  });

  it("follows the live value again as soon as it agrees", async () => {
    const { live, answers, control } = setup(1000);
    control.value = 7;
    answers[0]!();
    await vi.advanceTimersByTimeAsync(1);
    live.value = 7;
    await nextTick();
    live.value = 8;
    expect(control.value).toBe(8);
  });

  it("falls back to the live value after a failed write", async () => {
    vi.useFakeTimers();
    const control = effectScope().run(() => useLocalEcho(() => 1, () => Promise.reject(new Error("no"))))!;
    control.value = 2;
    await vi.runAllTimersAsync();
    expect(control.value).toBe(1);
  });
});
