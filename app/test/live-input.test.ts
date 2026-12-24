// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import { frameLatest, useLocalEcho, useUnsettled } from "@src/composables/liveInput";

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
  vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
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

  it("sends the pending value as the window closes", () => {
    const closing: (() => void)[] = [];
    vi.stubGlobal("window", { addEventListener: (_: string, fn: () => void) => closing.push(fn),
      removeEventListener: (_: string, fn: () => void) => closing.splice(closing.indexOf(fn), 1) });
    const sent: number[] = [];
    const scope = effectScope();
    const input = scope.run(() => frameLatest<number>(v => sent.push(v)))!;
    input.push(1);
    input.push(2);
    closing[0]();
    expect(sent).toEqual([1, 2]);
    scope.stop();
    expect(sent).toEqual([1, 2]);
    expect(closing).toEqual([]);
  });

  it("sends the pending value of a window whose frames stop", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    const input = frameLatest<number>(v => sent.push(v));
    input.push(1);
    input.push(2);
    page.hidden = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([1, 2]);
    await vi.runAllTimersAsync();
    expect(sent).toEqual([1, 2]);
    expect(frames.size).toBe(0);
  });

  it("sends the pending value of a control that goes away", () => {
    const sent: number[] = [];
    const scope = effectScope();
    const input = scope.run(() => frameLatest<number>(v => sent.push(v)))!;
    input.push(1);
    input.push(2);
    scope.stop();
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

  it("keeps a correction back while the control is held", async () => {
    vi.useFakeTimers();
    const live = shallowRef(20), held = shallowRef(true);
    const control = effectScope().run(() => useLocalEcho(() => live.value, () => {}, { settleMs: 100, held: () => held.value }))!;
    control.value = 50;
    await vi.advanceTimersByTimeAsync(5000);
    expect(control.value).toBe(50);
    held.value = false;
    await vi.advanceTimersByTimeAsync(99);
    expect(control.value).toBe(50);
    await vi.advanceTimersByTimeAsync(1);
    expect(control.value).toBe(20);
  });

  it("adds up steps smaller than the live value resolves", async () => {
    const { live, answers, control } = setup(1000);
    for (let i = 0; i < 3; i++) {
      control.value += 0.001;
      answers[i]!();
      await vi.advanceTimersByTimeAsync(30);
    }
    expect(control.value).toBeCloseTo(0.003, 9);
    live.value = 0.003;
    await vi.runAllTimersAsync();
    expect(control.value).toBe(0.003);
  });

  it("falls back to the live value after a failed write", async () => {
    vi.useFakeTimers();
    const control = effectScope().run(() => useLocalEcho(() => 1, () => Promise.reject(new Error("no"))))!;
    control.value = 2;
    await vi.runAllTimersAsync();
    expect(control.value).toBe(1);
  });
});

describe("useUnsettled", () => {
  it("holds from the first change until the source has rested", async () => {
    vi.useFakeTimers();
    const source = shallowRef(0);
    const unsettled = effectScope().run(() => useUnsettled(source, 500))!;
    expect(unsettled.value).toBe(false);
    for (let i = 1; i <= 3; i++) {
      source.value = i;
      await vi.advanceTimersByTimeAsync(400);
      expect(unsettled.value).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(unsettled.value).toBe(false);
  });
});
