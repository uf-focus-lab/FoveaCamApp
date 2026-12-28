// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// How long the loop runs after a drag: by target, and what a passed deadline may still stop.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VergenceDeadline } from "@modules/mirror-link/vergence-deadline";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function deadline(budgetMs = 1000) {
  const due: (() => boolean)[] = [];
  return { due, deadline: new VergenceDeadline(() => budgetMs, d => due.push(d)) };
}

describe("the vergence deadline", () => {
  it("passes once, its budget after the target was set", () => {
    const { deadline: d, due } = deadline();
    d.arm(1);
    vi.advanceTimersByTime(999);
    expect([d.expired, due.length]).toEqual([false, 0]);
    vi.advanceTimersByTime(1);
    expect([d.expired, due.length, due[0]!()]).toEqual([true, 1, true]);
    vi.advanceTimersByTime(5000);
    expect(due).toHaveLength(1);
  });

  it("is kept by the same target, renewed by a new one", () => {
    const { deadline: d, due } = deadline();
    d.arm(1);
    vi.advanceTimersByTime(600);
    d.arm(1);
    vi.advanceTimersByTime(400);
    expect(due).toHaveLength(1);
    d.arm(2);
    expect([d.expired, due[0]!()]).toEqual([false, false]);
    vi.advanceTimersByTime(600);
    d.arm(3);
    vi.advanceTimersByTime(999);
    expect(due).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(due).toHaveLength(2);
  });

  it("cleared, never passes, and stops nothing once it had", () => {
    const { deadline: d, due } = deadline();
    d.arm(1);
    d.clear();
    vi.advanceTimersByTime(5000);
    expect(due).toHaveLength(0);
    d.arm(1);
    vi.advanceTimersByTime(1000);
    d.clear();
    expect([d.expired, due[0]!()]).toEqual([false, false]);
  });
});
