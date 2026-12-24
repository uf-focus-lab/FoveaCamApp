// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { useWideEdits } from "@modules/multi-fovea/wide-edits";

afterEach(() => vi.useRealTimers());
function setup() {
  vi.useFakeTimers();
  const scope = effectScope();
  const answers: (() => void)[] = [];
  const send = vi.fn((_key: string, _value: number) => new Promise<void>(resolve => answers.push(resolve)));
  return { ...scope.run(() => useWideEdits(send))!, send, answers, close: () => scope.stop() };
}

it("sends a burst of steps as one write", async () => {
  const { edit, edits, send, answers } = setup();
  for (const value of [60, 61, 62]) edit("fps", value);
  await vi.advanceTimersByTimeAsync(140);
  expect(send.mock.calls).toEqual([["fps", 62]]);
  answers[0]();
  await vi.advanceTimersByTimeAsync(0);
  expect(edits).toEqual({});
});

it("sends what is still waiting as the panel closes, and nothing twice", async () => {
  const { edit, send, close } = setup();
  edit("fps", 60);
  await vi.advanceTimersByTimeAsync(140);
  edit("gainDb", 3);
  close();
  expect(send.mock.calls).toEqual([["fps", 60], ["gainDb", 3]]);
  await vi.runAllTimersAsync();
  expect(send).toHaveBeenCalledTimes(2);
});
